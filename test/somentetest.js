/**
 * 12/12 (17814993946, #1414): no resumo trocou para entrega e disse "Sim" —
 * o pedido quebrou sem endereço; repetiu "1 x bacon" e virou 2; "Somente um"
 * não foi entendido; saiu cobrado em dobro.
 */
process.env.DATABASE_URL = 'postgresql://fake';
process.env.BUSINESS_NAME = 'Point Burger';
process.env.AI_ENABLED = 'on';
process.env.FLUXO_GUIADO = 'on';

const PROJECT = require('path').resolve(__dirname, '..');
const menuProducao = require('./fixtures/menu-producao.json');
const config = require(`${PROJECT}/src/services/config`);
const getReal = config.get;
config.get = (chave) => (chave === 'menu' ? menuProducao : getReal(chave));
require(`${PROJECT}/src/services/schedule`).isOpen = () => true;
require('./comentrega').ligar();

const criados = [];
const dbPath = require.resolve(`${PROJECT}/src/db/queries`);
require(dbPath);
require.cache[dbPath].exports = new Proxy({
  upsertCustomer: async (c) => ({ id: 1, ...c }),
  createOrder: async (o) => { const p = { id: 1414 + criados.length, status: 'pending', ...o, order_type: o.orderType, total: o.total }; criados.push(p); return p; },
  createZellePayment: async (p) => ({ ...p, status: 'pending' }),
  createCashPayment: async (p) => ({ ...p, status: 'cash_due' }),
}, { get: (alvo, k) => alvo[k] || (async () => null) });
require(`${PROJECT}/src/bot/notify`).send = async () => true;

const VAZIA = {
  itens: [], ambiguos: [], correcoes: [], refazer_lista: false, concluiu_itens: false,
  entrega: null, cidade: null, endereco: null, nome: null, pagamento: null, troco: null,
  confirma_resumo: null, pergunta: null, cancelar: false,
};
let proxima = VAZIA;
const provPath = require.resolve(`${PROJECT}/src/ai/provider`);
const provReal = require(provPath);
require.cache[provPath].exports = {
  ...provReal,
  habilitada: () => true, getProviderName: () => 'mistral', getModelo: () => 'mistral-small-latest', leitora: () => null,
  get: () => ({
    extrair: async (pedido) => {
      if (pedido.nome === 'pergunta_cadastrada') return { texto: JSON.stringify({ numero: null }), concluida: true, uso: { tokensIn: 1, tokensOut: 1 } };
      return { texto: JSON.stringify({ ...VAZIA, ...proxima }), concluida: true, uso: { tokensIn: 1, tokensOut: 1 } };
    },
    conversar: async () => { throw new Error('o agente antigo não deveria ser chamado'); },
  }),
};

const router = require(`${PROJECT}/src/bot/router`);
const session = require(`${PROJECT}/src/bot/session`);

function checar(cond, msg) {
  if (!cond) throw new Error(msg);
  console.log(`\x1b[32m   OK: ${msg}\x1b[0m`);
}
const X = (produto, qtd, trecho) => ({ produto, qtd, sem: [], com: [], salsicha: null, ponto_bife: null,
  ponto_bacon: null, maionese_a_parte: false, trecho });
let n = 0;
let tel = '';
async function falar(texto, leitura = {}, novo = false) {
  if (novo || !tel) tel = `155577987${String(++n).padStart(2, '0')}`;
  proxima = leitura;
  const saidas = [];
  await router.route(tel, texto, async (t) => saidas.push(t));
  return { r: saidas.join('\n---\n'), s: session.get(tel) };
}
const qtd = (s) => (s.cart || []).reduce((t, l) => t + l.qty, 0);

(async () => {
  // A conversa de 12/12.
  await falar('Boa noite', {}, true);
  await falar('1 x bacon', { itens: [X('xbacon', 1, '1 x bacon')] });
  await falar('Retirada', { entrega: 'retirada' });
  await falar('Fernando', { nome: 'Fernando' });
  let { s } = await falar('Zelle');
  checar(s.state === 'CONFIRM', 'resumo na tela (retirada, Zelle)');
  let { r } = await falar('Vou querer para entregar', { entrega: 'entrega' });
  ({ r, s } = await falar('Sim'));
  checar(!criados.length && !/Não consegui fechar/.test(r), '"Sim" depois de trocar para entrega sem endereço: não quebra nem cria pedido');
  checar(s.orderType === 'delivery' && /endere|cidade/i.test(r), '   e pede o que falta (endereço/cidade)');

  ({ s } = await falar('Vou fazer retirada', { entrega: 'retirada' }));
  checar(s.orderType === 'pickup', '"Vou fazer retirada": volta para retirada');
  ({ r, s } = await falar('1 x bacon', {}));
  checar(qtd(s) === 1, '"1 x bacon" repetido com o resumo: continua 1 (antes virava 2)');
  ({ r, s } = await falar('mais 1 x bacon', { itens: [X('xbacon', 1, 'mais 1 x bacon')] }));
  checar(qtd(s) === 2, '"mais 1 x bacon": aí sim soma');

  // "Somente N".
  ({ r, s } = await falar('Somente um'));
  checar(qtd(s) === 1, '"Somente um" com 2: fica 1');
  ({ s } = await falar('só quero 3'));
  checar(qtd(s) === 3, '"só quero 3": fica 3');
  ({ s } = await falar('apenas 2'));
  checar(qtd(s) === 2, '"apenas 2": fica 2');
  ({ r, s } = await falar('Sim'));
  checar(criados.length === 1 && criados[0].items.reduce((t, l) => t + l.qty, 0) === 2 && criados[0].orderType === 'pickup',
    'confirma: pedido de retirada com a quantidade que ele disse');

  // Com dois lanches diferentes, "somente um" não adivinha.
  await falar('Boa noite', {}, true);
  await falar('1 x bacon e 1 x tudo', { itens: [X('xbacon', 1, '1 x bacon'), X('x_tudo', 1, '1 x tudo')] });
  ({ s } = await falar('somente um'));
  checar(qtd(s) === 2, 'dois lanches diferentes: "somente um" não mexe sozinho');

  // Entrega completa continua criando normalmente.
  await falar('Boa noite', {}, true);
  await falar('1 x tudo', { itens: [X('x_tudo', 1, '1 x tudo')] });
  await falar('entrega 21 glenwood ave Medford', { entrega: 'entrega', cidade: 'Medford', endereco: '21 glenwood ave' });
  await falar('Ana', { nome: 'Ana' });
  await falar('cash');
  ({ s } = await falar('sim'));
  checar(criados.length === 2 && criados[1].orderType === 'delivery', 'entrega com endereço: cria como antes');

  console.log('\n\x1b[32msomentetest: tudo passou.\x1b[0m');
  process.exit(0);
})().catch((err) => {
  console.error(`\x1b[31m   FALHOU: ${err.stack || err.message}\x1b[0m`);
  process.exit(1);
});
