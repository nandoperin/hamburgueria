/**
 * Dono, 13/12: com a loja fechada o app da impressora caía e voltava o dia
 * todo. Fechada há 30 min, o servidor manda dormir até 15 min antes de abrir.
 */
const PROJECT = require('path').resolve(__dirname, '..');
const dbPath = require.resolve(`${PROJECT}/src/db/queries`);
require(dbPath);
require.cache[dbPath].exports = new Proxy({}, { get: () => async () => null });

const schedule = require(`${PROJECT}/src/services/schedule`);
let aberta = true;
let abre = null;
schedule.isOpen = () => aberta;
schedule.proximaAbertura = () => abre;

const realtime = require(`${PROJECT}/src/services/printer-realtime`);

function checar(cond, msg) {
  if (!cond) throw new Error(msg);
  console.log(`\x1b[32m   OK: ${msg}\x1b[0m`);
}
const MIN = 60 * 1000;
const H = 60 * MIN;

const t0 = Date.now();
checar(realtime.horario(t0).dormir === false, 'loja aberta: não dorme');

aberta = false;
abre = new Date(t0 + 20 * H);
checar(realtime.horario(t0 + 10 * MIN).dormir === false, 'fechou há 10 min: continua acordada');
checar(realtime.horario(t0 + 29 * MIN).dormir === false, 'fechou há 29 min: continua acordada');

const e = realtime.horario(t0 + 31 * MIN);
checar(e.dormir === true && e.type === 'horario', 'fechou há 31 min: dorme');
checar(e.acordarEm === abre.getTime() - 15 * MIN, '   e acorda 15 min antes de abrir');
checar(!JSON.stringify(e).includes('"print"'), '   mensagem que o app antigo ignora (não tem "print")');

abre = new Date(t0 + 40 * MIN);
checar(realtime.horario(t0 + 31 * MIN).dormir === false, 'abre em menos de 15 min: não dorme');

abre = null;
checar(realtime.horario(t0 + 2 * H).dormir === false, 'sem próxima abertura conhecida: não dorme');

// Abriu de novo: a contagem dos 30 min recomeça no próximo fechamento.
aberta = true;
realtime.horario(t0 + 3 * H);
aberta = false;
abre = new Date(t0 + 30 * H);
checar(realtime.horario(t0 + 3 * H + 10 * MIN).dormir === false, 'reabriu e fechou de novo: espera outros 30 min');
checar(realtime.horario(t0 + 3 * H + 31 * MIN).dormir === true, '   e depois dorme');

// O alerta de comanda não impressa só vigia com a loja aberta.
const fonte = require('fs').readFileSync(`${PROJECT}/src/services/printwatch.js`, 'utf8');
checar(/if \(!require\('\.\/schedule'\)\.isOpen\(\)\) return;/.test(fonte), 'alerta de 2 min: só com a loja aberta');

console.log('\n\x1b[32mimpressoradormetest: tudo passou.\x1b[0m');
process.exit(0);
