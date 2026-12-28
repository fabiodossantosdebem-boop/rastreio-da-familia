// Servidor do Rastreio da Família (Node.js, sem dependências).
//
// Uso local:   node server.js                 (porta 8080)
// Na nuvem:    rode atrás de HTTPS (Render/Cloud Run/etc. já dão HTTPS).
//              A porta vem da variável PORT que o serviço define.
//
// Segurança do teste em família:
//  - O código da família é a "senha do grupo": quem tem o código entra.
//    Use um código longo e não divulgue. Um grupo nunca vê o outro.
//  - Cada celular tem um token próprio (gerado no app). Na primeira vez o
//    servidor guarda só o HASH do token ligado ao aparelho; depois, só
//    aceita pedidos daquele aparelho com o mesmo token. Assim, ninguém
//    consegue se passar por um membro já registrado nem apagar a
//    localização dele.
//  - Quando a pessoa pausa, a localização dela é APAGADA do servidor.
//  - Alertas guardam no máximo os 50 últimos por família e somem em 7 dias.
//  - Membros sem sinal há mais de 30 dias são removidos.
//  - Limite de tamanho do pedido e de pedidos por minuto (anti-abuso).
//
// Dados: por padrão ficam em memória (somem se o servidor reiniciar —
// os celulares se registram de novo sozinhos na próxima atualização).
// Se definir DATA_FILE=/caminho/dados.json, guarda em arquivo.
// Para vender o app: banco de dados + conta por pessoa + push (FCM).

const http = require("http");
const crypto = require("crypto");
const fs = require("fs");

const PORT = process.env.PORT || 8080;
const API_KEY = process.env.API_KEY || ""; // opcional; se definir, o app precisa da mesma
const DATA_FILE = process.env.DATA_FILE || "";
const MAX_BODY = 160 * 1024; // foto pequena em base64 cabe aqui
const MAX_ALERTS = 50;
const ALERT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MEMBER_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// codigo -> { members: Map(deviceId -> membro), alerts: [] }
let families = new Map();

function load() {
  if (!DATA_FILE) return;
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    families = new Map(Object.entries(raw).map(([code, fam]) => [code, {
      members: new Map(Object.entries(fam.members || {})),
      alerts: fam.alerts || [],
    }]));
    console.log("Dados carregados de " + DATA_FILE);
  } catch { /* arquivo ainda não existe: começa vazio */ }
}
let saveTimer = null;
function save() {
  if (!DATA_FILE) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      const obj = {};
      for (const [code, fam] of families) {
        obj[code] = { members: Object.fromEntries(fam.members), alerts: fam.alerts };
      }
      fs.writeFileSync(DATA_FILE + ".tmp", JSON.stringify(obj));
      fs.renameSync(DATA_FILE + ".tmp", DATA_FILE);
    } catch (e) { console.error("Falha ao salvar dados:", e.message); }
  }, 500);
}
load();

function send(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

const hash = (s) => crypto.createHash("sha256").update(s).digest("hex");
function safeEqual(a, b) {
  const ba = Buffer.from(a), bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
const cleanCode = (s) => {
  let v = String(s || "");
  try { v = decodeURIComponent(v.replace(/\+/g, " ")); } catch {}
  return v.trim().toUpperCase().slice(0, 32);
};
const cleanId = (s) => String(s || "").trim().slice(0, 80);
const numOrNull = (v, min, max) =>
  typeof v === "number" && isFinite(v) && v >= min && v <= max ? v : null;

function family(code) {
  if (!families.has(code)) families.set(code, { members: new Map(), alerts: [] });
  return families.get(code);
}

function prune(fam) {
  const now = Date.now();
  fam.alerts = fam.alerts.filter((a) => now - a.createdAt < ALERT_TTL_MS).slice(0, MAX_ALERTS);
  for (const [id, m] of fam.members) {
    if (now - (m.updatedAt || 0) > MEMBER_TTL_MS) fam.members.delete(id);
  }
}

// Autentica o aparelho. Se ainda não existe, registra (primeira vez).
// Retorna { fam, member } ou null (e já responde o erro).
function authDevice(req, res, code, deviceId, { register = false } = {}) {
  const token = String(req.headers["x-device-token"] || "");
  if (!code || code.length < 4) { send(res, 400, { error: "código da família inválido" }); return null; }
  if (!deviceId) { send(res, 400, { error: "deviceId é obrigatório" }); return null; }
  if (token.length < 16) { send(res, 401, { error: "token do aparelho ausente" }); return null; }
  const fam = family(code);
  prune(fam);
  const existing = fam.members.get(deviceId);
  if (existing) {
    if (!safeEqual(existing.tokenHash, hash(token))) {
      send(res, 403, { error: "token não confere para este aparelho" });
      return null;
    }
    return { fam, member: existing };
  }
  if (!register) { send(res, 401, { error: "aparelho ainda não registrado neste grupo" }); return null; }
  const member = {
    tokenHash: hash(token), name: "Sem nome", sharing: false, emergency: false,
    color: "", avatar: "", phone: "", battery: null,
    lat: null, lng: null, updatedAt: Date.now(),
  };
  fam.members.set(deviceId, member);
  save();
  return { fam, member };
}

function publicMember(m) {
  return {
    name: m.name, sharing: m.sharing, emergency: !!m.emergency,
    color: m.color, avatar: m.avatar, phone: m.phone, battery: m.battery,
    lat: m.sharing || m.emergency ? m.lat : null,
    lng: m.sharing || m.emergency ? m.lng : null,
    updatedAt: m.updatedAt,
  };
}

// Limite simples: 240 pedidos/minuto por IP (emergência manda 2/min por pessoa).
const hits = new Map();
function rateLimited(req) {
  const ip = req.socket.remoteAddress || "?";
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < 60_000);
  arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 5000) hits.clear();
  return arr.length > 240;
}

function readBody(req, res, cb) {
  let size = 0; const chunks = [];
  req.on("data", (c) => {
    size += c.length;
    if (size > MAX_BODY) { send(res, 413, { error: "pedido grande demais" }); req.destroy(); return; }
    chunks.push(c);
  });
  req.on("end", () => {
    try { cb(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); }
    catch { send(res, 400, { error: "JSON inválido" }); }
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
    return send(res, 200, { ok: true, app: "rastreio-da-familia", versao: 2 });
  }
  if (API_KEY && !safeEqual(String(req.headers["x-api-key"] || ""), API_KEY)) {
    return send(res, 401, { error: "chave inválida" });
  }
  if (rateLimited(req)) return send(res, 429, { error: "muitos pedidos; tente em instantes" });

  // Registrar o aparelho no grupo (sem enviar localização).
  if (req.method === "POST" && url.pathname === "/register") {
    return readBody(req, res, (b) => {
      const a = authDevice(req, res, cleanCode(b.familyCode), cleanId(b.deviceId), { register: true });
      if (!a) return;
      if (b.name) a.member.name = String(b.name).slice(0, 60);
      a.member.updatedAt = Date.now();
      save();
      send(res, 200, { ok: true, membros: a.fam.members.size });
    });
  }

  // Enviar/atualizar a própria localização e perfil.
  if (req.method === "POST" && url.pathname === "/location") {
    return readBody(req, res, (b) => {
      const a = authDevice(req, res, cleanCode(b.familyCode), cleanId(b.deviceId), { register: true });
      if (!a) return;
      const m = a.member;
      m.name = String(b.name || m.name || "Sem nome").slice(0, 60);
      m.sharing = !!b.sharing;
      m.emergency = !!b.emergency;
      if (typeof b.color === "string") m.color = b.color.slice(0, 9);
      if (typeof b.avatar === "string") m.avatar = b.avatar.slice(0, 60000);
      if (typeof b.phone === "string") m.phone = b.phone.slice(0, 20);
      m.battery = numOrNull(b.battery, 0, 100);
      if (m.sharing || m.emergency) {
        m.lat = numOrNull(b.lat, -90, 90);
        m.lng = numOrNull(b.lng, -180, 180);
      } else {
        m.lat = null; m.lng = null; // pausou: apaga a localização do servidor
      }
      m.updatedAt = Date.now(); // horário do servidor, não do celular
      save();
      send(res, 200, { ok: true });
    });
  }

  // Alerta de emergência ou encerramento.
  if (req.method === "POST" && url.pathname === "/alert") {
    return readBody(req, res, (b) => {
      const a = authDevice(req, res, cleanCode(b.familyCode), cleanId(b.deviceId), { register: true });
      if (!a) return;
      const type = b.type === "encerrada" ? "encerrada" : "emergencia";
      const alert = {
        name: String(b.name || a.member.name || "Sem nome").slice(0, 60),
        type,
        color: typeof b.color === "string" ? b.color.slice(0, 9) : a.member.color,
        message: String(b.message || "Situação de emergência!").slice(0, 300),
        avatar: typeof b.avatar === "string" ? b.avatar.slice(0, 60000) : a.member.avatar,
        phone: String(b.phone || a.member.phone || "").slice(0, 20),
        battery: numOrNull(b.battery, 0, 100),
        lat: numOrNull(b.lat, -90, 90),
        lng: numOrNull(b.lng, -180, 180),
        createdAt: Date.now(),
      };
      a.fam.alerts.unshift(alert);
      a.member.emergency = type === "emergencia";
      if (alert.lat !== null) { a.member.lat = alert.lat; a.member.lng = alert.lng; }
      a.member.updatedAt = Date.now();
      prune(a.fam);
      save();
      // TODO push: aqui o servidor deve disparar FCM para os aparelhos da
      // família. Sem FCM, o alerta aparece quando a pessoa abre o app e
      // toca em "Ver alertas do grupo" (ou atualiza a lista).
      send(res, 200, { ok: true });
    });
  }

  if (req.method === "GET" && url.pathname === "/members") {
    const a = authDevice(req, res,
      cleanCode(req.headers["x-family-code"] || url.searchParams.get("familyCode")),
      cleanId(req.headers["x-device-id"]));
    if (!a) return;
    return send(res, 200, { members: [...a.fam.members.values()].map(publicMember) });
  }

  if (req.method === "GET" && url.pathname === "/alerts") {
    const a = authDevice(req, res,
      cleanCode(req.headers["x-family-code"] || url.searchParams.get("familyCode")),
      cleanId(req.headers["x-device-id"]));
    if (!a) return;
    return send(res, 200, { alerts: a.fam.alerts });
  }

  send(res, 404, { error: "rota não encontrada" });
});

server.listen(PORT, () => console.log("Rastreio da Família: servidor na porta " + PORT));
