/**
 * Baileys #2858/#2883: a stanza <status> solta precisa de ack, senão o
 * WhatsApp derruba a conexão a cada 50 min (500) e a sessão emudece (30/11–03/12).
 */
process.env.DATABASE_URL = 'postgresql://fake';
process.env.LOG_LEVEL = 'silent';

const { EventEmitter } = require('events');
const PROJECT = require('path').resolve(__dirname, '..');
const baileysPath = require.resolve('@whiskeysockets/baileys');
const enviados = [];
let ws;
require.cache[baileysPath] = {
  id: baileysPath, filename: baileysPath, loaded: true,
  exports: {
    default: () => {
      ws = new EventEmitter();
      return { ev: { on: () => {} }, ws, sendNode: async (n) => { enviados.push(n); }, sendMessage: async () => {}, updateMediaMessage: async () => {} };
    },
    useMultiFileAuthState: async () => ({ state: { creds: { registered: true } }, saveCreds: async () => {} }),
    DisconnectReason: { loggedOut: 401, restartRequired: 515 },
    fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 0] }),
    downloadMediaMessage: async () => Buffer.from(''),
  },
};

function checar(cond, msg) {
  if (!cond) throw new Error(msg);
  console.log(`\x1b[32m   OK: ${msg}\x1b[0m`);
}

(async () => {
  await require(`${PROJECT}/src/bot/index`).start();
  ws.emit('CB:status', { tag: 'status', attrs: { id: 'ABC123', from: '15550001111@s.whatsapp.net', type: 'text', participant: '15550002222@lid' } });
  await new Promise((r) => setImmediate(r));
  const ack = enviados[0];
  checar(ack && ack.tag === 'ack', '<status> recebido: manda ack');
  checar(ack.attrs.id === 'ABC123' && ack.attrs.to === '15550001111@s.whatsapp.net' && ack.attrs.class === 'status',
    '   com id, destino e class "status", como o PR #2883');
  checar(ack.attrs.type === 'text' && ack.attrs.participant === '15550002222@lid', '   e type/participant quando vêm');
  ws.emit('CB:status', { tag: 'status', attrs: {} });
  await new Promise((r) => setImmediate(r));
  checar(enviados.length === 1, 'stanza sem id: não manda nada');
  console.log('\n\x1b[32mstatusacktest: tudo passou.\x1b[0m');
  process.exit(0);
})().catch((err) => {
  console.error(`\x1b[31m   FALHOU: ${err.stack || err.message}\x1b[0m`);
  process.exit(1);
});
