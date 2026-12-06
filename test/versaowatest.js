/**
 * 05/12: fetchLatestBaileysVersion dava 404 e o bot anunciava a versão de
 * julho; o WhatsApp recusava toda conexão nova com 405. Agora a versão vem do
 * próprio WhatsApp Web, com a do Baileys como reserva.
 */
process.env.DATABASE_URL = 'postgresql://fake';
process.env.LOG_LEVEL = 'silent';

const PROJECT = require('path').resolve(__dirname, '..');
const baileysPath = require.resolve('@whiskeysockets/baileys');
let versaoUsada = null;
let webFalha = false;
require.cache[baileysPath] = {
  id: baileysPath, filename: baileysPath, loaded: true,
  exports: {
    default: (cfg) => { versaoUsada = cfg.version; return { ev: { on: () => {} }, sendMessage: async () => {}, updateMediaMessage: async () => {} }; },
    useMultiFileAuthState: async () => ({ state: { creds: { registered: true } }, saveCreds: async () => {} }),
    DisconnectReason: { loggedOut: 401, restartRequired: 515 },
    fetchLatestWaWebVersion: async () => { if (webFalha) throw new Error('fora'); return { version: [2, 3000, 1057588976], isLatest: true }; },
    fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1043857760], isLatest: false }),
    downloadMediaMessage: async () => Buffer.from(''),
  },
};

function checar(cond, msg) {
  if (!cond) throw new Error(msg);
  console.log(`\x1b[32m   OK: ${msg}\x1b[0m`);
}

(async () => {
  const bot = require(`${PROJECT}/src/bot/index`);
  await bot.start();
  checar(versaoUsada.join('.') === '2.3000.1057588976', 'anuncia a versão atual do WhatsApp Web');
  webFalha = true;
  await bot.start();
  checar(versaoUsada.join('.') === '2.3000.1043857760', 'WhatsApp Web fora: usa a reserva do Baileys, sem quebrar');
  console.log('\n\x1b[32mversaowatest: tudo passou.\x1b[0m');
  process.exit(0);
})().catch((err) => {
  console.error(`\x1b[31m   FALHOU: ${err.stack || err.message}\x1b[0m`);
  process.exit(1);
});
