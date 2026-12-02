/**
 * Depois de um 405 (ou das tentativas esgotadas), o bot desistia e ficava sem
 * WhatsApp até alguém reiniciar: 24 h em 30/11. Agora tenta de novo em 30 min.
 */
process.env.DATABASE_URL = 'postgresql://fake';
process.env.LOG_LEVEL = 'silent';

const PROJECT = require('path').resolve(__dirname, '..');
const baileysPath = require.resolve('@whiskeysockets/baileys');
let sockets = 0;
let listeners = {};
require.cache[baileysPath] = {
  id: baileysPath, filename: baileysPath, loaded: true,
  exports: {
    default: () => {
      sockets += 1;
      listeners = {};
      return { ev: { on: (e, h) => { listeners[e] = h; } }, sendMessage: async () => {}, updateMediaMessage: async () => {}, user: { id: '15550000000:1@s.whatsapp.net' } };
    },
    useMultiFileAuthState: async () => ({ state: { creds: { registered: true } }, saveCreds: async () => {} }),
    DisconnectReason: { loggedOut: 401, restartRequired: 515 },
    fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 0] }),
    downloadMediaMessage: async () => Buffer.from(''),
  },
};

// Relógio de mentira: guarda os timers em vez de esperar.
const timers = [];
const setTimeoutReal = global.setTimeout;
global.setTimeout = (fn, ms) => { const t = { fn, ms, unref() { return t; } }; timers.push(t); return t; };
global.clearTimeout = (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); };

function checar(cond, msg) {
  if (!cond) throw new Error(msg);
  console.log(`\x1b[32m   OK: ${msg}\x1b[0m`);
}
const fechar = (status) => listeners['connection.update']({ connection: 'close', lastDisconnect: { error: { output: { statusCode: status } } } });
const TRINTA = 30 * 60 * 1000;
const esperar = () => new Promise((r) => setImmediate(r));

(async () => {
  const bot = require(`${PROJECT}/src/bot/index`);
  await bot.start();
  checar(sockets === 1, 'conectou');

  timers.length = 0;
  await fechar(405);
  const longo = timers.filter((t) => t.ms === TRINTA);
  checar(longo.length === 1, '405: agenda nova tentativa em 30 min (antes desistia)');
  await fechar(405);
  checar(timers.filter((t) => t.ms === TRINTA).length === 1, '   um 405 repetido não agenda duas vezes');

  longo[0].fn();
  await esperar(); await esperar();
  checar(sockets === 2, '   passados 30 min, tenta conectar de novo');

  timers.length = 0;
  await fechar(405);
  checar(timers.filter((t) => t.ms === TRINTA).length === 1, '   caiu de novo com 405: agenda outra');
  await listeners['connection.update']({ connection: 'open' });
  checar(!timers.some((t) => t.ms === TRINTA), 'conectou por conta própria: a tentativa agendada é cancelada');

  // Tentativas esgotadas: também volta a tentar em 30 min.
  timers.length = 0;
  for (let i = 0; i < 9; i += 1) {
    await fechar(500);
    const curto = timers.find((t) => t.ms < TRINTA);
    if (curto) { timers.splice(timers.indexOf(curto), 1); curto.fn(); await esperar(); await esperar(); }
  }
  checar(timers.some((t) => t.ms === TRINTA), '8 tentativas esgotadas: agenda nova tentativa em 30 min');

  global.setTimeout = setTimeoutReal;
  console.log('\n\x1b[32mreconexaotest: tudo passou.\x1b[0m');
  process.exit(0);
})().catch((err) => {
  console.error(`\x1b[31m   FALHOU: ${err.stack || err.message}\x1b[0m`);
  process.exit(1);
});
