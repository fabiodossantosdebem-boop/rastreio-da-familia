# Servidor de sincronização (backend)

Servidor Node.js **sem dependências** que liga os celulares da família.
Passo a passo simples para hospedar grátis: ver **`../SERVIDOR.md`**
(recomendado para testar: Render Free).

## Rodar local (teste de programador)
```bash
node server.js            # porta 8080
node test-server.js       # teste de ponta a ponta com membros fictícios
PORT=3000 node server.js  # outra porta
DATA_FILE=dados.json node server.js   # guarda dados em arquivo
API_KEY=uma-chave node server.js      # exige o cabeçalho X-Api-Key
```

## Como o app usa
No app, a pessoa cola a URL do servidor no campo **"Servidor da
família"** (fica salva no aparelho; não precisa recompilar). Como
alternativa para quem compila, `BackendConfig.BASE_URL` continua valendo
se o campo estiver vazio. O endereço precisa ser **https**.

## Rotas
Todas (menos `/health`) exigem o cabeçalho `X-Device-Token` do aparelho.
Na primeira vez, o servidor registra o aparelho no grupo e guarda só o
hash do token; depois, só aceita pedidos com o mesmo token.

- `GET  /health` — responde `{ok:true, app:"rastreio-da-familia"}`.
- `POST /register` — `{familyCode, deviceId, name}` entra no grupo.
- `POST /location` — `{familyCode, deviceId, name, sharing, emergency,
  lat, lng, color, avatar, phone, battery}`. Pausar (`sharing:false` e
  sem emergência) **apaga a localização** guardada.
- `POST /alert` — `{familyCode, deviceId, name, type:
  "emergencia"|"encerrada", message, lat, lng, battery, phone, color,
  avatar}`.
- `GET  /members` — cabeçalhos `X-Family-Code`, `X-Device-Id`,
  `X-Device-Token`. Responde os membros **só daquele grupo**.
- `GET  /alerts` — idem; últimos alertas do grupo (máx. 50, 7 dias).

## Segurança e limites do teste
- O código da família é a senha do grupo (use o código de 10 caracteres
  gerado no app e não divulgue). Um grupo nunca vê o outro.
- Token por aparelho (hash no servidor) impede se passar por um membro
  já registrado ou apagar a localização dele.
- Sem histórico de trajetos; membro sem sinal há 30 dias é removido.
- Limite de 240 pedidos/minuto por IP e corpo máximo de 160 KB.
- Dados em memória por padrão (somem ao reiniciar; os celulares se
  registram de novo sozinhos). `DATA_FILE` guarda em arquivo JSON.
- **Push (FCM) ainda não está ligado**: o alerta aparece quando a pessoa
  abre o app e atualiza. Para vender o app: banco de dados + conta por
  pessoa + FCM + validação da assinatura Premium (ver `../SERVIDOR.md`
  e `../MONETIZACAO.md`).
