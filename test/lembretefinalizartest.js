/**
 * Lembrete antes do resumo (dono, 13/12): pediu os itens e parou sem mandar o
 * endereço ou sem escolher o pagamento. 10 minutos, uma vez, com a pergunta
 * que falta; a conversa não muda.
 */
process.env.DATABASE_URL = 'postgresql://fake';
process.env.BUSINESS_NAME = 'Point Burger';
process.env.AI_ENABLED = 'off';

const PROJECT = require('path').resolve(__dirname, '..');
const schedule = require(`${PROJECT}/src/services/schedule`);
let aberta = true;
schedule.isOpen = () => aberta;
require('./comentrega').ligar();

const dbPath = require.resolve(`${PROJECT}/src/db/queries`);
require(dbPath);
require.cache[dbPath].exports = new Proxy({}, { get: () => async () => null });

const enviados = [];
const notify = require(`${PROJECT}/src/bot/notify`);
notify.send = async (phone, texto) => { enviados.push({ phone, texto }); return true; };

const atendimento = require(`${PROJECT}/src/services/atendimento`);
const comAtendente = new Set();
atendimento.aberto = (phone) => (comAtendente.has(phone) ? { ate: Date.now() + 1 } : null);

const session = require(`${PROJECT}/src/bot/session`);
const lembrete = require(`${PROJECT}/src/services/lembrete-confirmacao`);

function checar(cond, msg) {
  if (!cond) throw new Error(msg);
  console.log(`\x1b[32m   OK: ${msg}\x1b[0m`);
}
const MIN = 60 * 1000;
const para = (tel) => enviados.filter((e) => e.phone === tel);

function parado(tel, minutos, campos = {}) {
  const s = session.get(tel);
  Object.assign(s, {
    lang: 'pt', state: 'ORDER',
    cart: [{ id: 'x_tudo', productId: 'x_tudo', name: 'X Tudo', qty: 1, price: 20 }],
    escolhaItensConcluida: true,
    ...campos,
  });
  s.lastActivity = Date.now() - minutos * MIN;
  return s;
}

(async () => {
  // Entrega escolhida, sem endereço.
  const A = '15557799001';
  const sa = parado(A, 11, { orderType: 'delivery' });
  const antes = JSON.stringify({ ...sa, lastActivity: undefined });
  await lembrete.verificar();
  checar(para(A).length === 1 && /não foi finalizado/.test(para(A)[0].texto) && /endere/i.test(para(A)[0].texto),
    'sem endereço há 11 min: lembra e pede o endereço');
  checar(JSON.stringify({ ...sa, lembreteFinalizar: undefined, lastActivity: undefined }) === antes,
    '   a conversa não muda (só a marca)');
  await lembrete.verificar();
  await lembrete.verificar(Date.now() + 5 * MIN);
  checar(para(A).length === 1, '   uma vez só');

  // Tudo preenchido, falta o pagamento.
  const B = '15557799002';
  parado(B, 12, { orderType: 'pickup', name: 'Ana', state: 'PAYMENT_METHOD' });
  await lembrete.verificar();
  checar(para(B).length === 1 && /Cash \(c\)/.test(para(B)[0].texto), 'sem pagamento: lembra com "Cash ou Zelle"');

  // Ainda sem o tipo.
  const C = '15557799003';
  parado(C, 12);
  await lembrete.verificar();
  checar(para(C).length === 1 && /Entrega ou retirada/.test(para(C)[0].texto), 'sem o tipo: pergunta entrega ou retirada');

  const D = '15557799004';
  parado(D, 5, { orderType: 'delivery' });
  await lembrete.verificar();
  checar(!para(D).length, '5 minutos: ainda não lembra');

  const E = '15557799005';
  parado(E, 12, { cart: [] });
  await lembrete.verificar();
  checar(!para(E).length, 'carrinho vazio: não lembra');

  const F = '15557799006';
  parado(F, 12, { orderType: 'delivery' });
  aberta = false;
  await lembrete.verificar();
  checar(!para(F).length, 'loja fechada: não lembra');
  aberta = true;

  const G = '15557799007';
  parado(G, 12, { orderType: 'delivery' });
  comAtendente.add(G);
  await lembrete.verificar();
  checar(!para(G).length, 'com atendente humano: não lembra');

  const H = '15557799008';
  parado(H, 12, { orderType: 'delivery', orderId: 77 });
  await lembrete.verificar();
  checar(!para(H).length, 'pedido já criado: não lembra');

  console.log('\n\x1b[32mlembretefinalizartest: tudo passou.\x1b[0m');
  process.exit(0);
})().catch((err) => {
  console.error(`\x1b[31m   FALHOU: ${err.stack || err.message}\x1b[0m`);
  process.exit(1);
});
