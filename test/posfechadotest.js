/**
 * Depois do pedido fechado (dono, 18/12): aviso de chegada não imprime; pergunta
 * cadastrada no painel é respondida antes de virar papel.
 */
process.env.DATABASE_URL = 'postgresql://fake';
process.env.BUSINESS_NAME = 'Point Burger';
process.env.AI_ENABLED = 'on';
process.env.FLUXO_GUIADO = 'on';
process.env.ADMIN_PHONE = '18573531025';

const PROJECT = require('path').resolve(__dirname, '..');
const menuProducao = require('./fixtures/menu-producao.json');
const config = require(`${PROJECT}/src/services/config`);
const getReal = config.get;
config.get = (chave) => (chave === 'menu' ? menuProducao : getReal(chave));
require(`${PROJECT}/src/services/schedule`).isOpen = () => true;

let proximoId = 1365;
const dbPath = require.resolve(`${PROJECT}/src/db/queries`);
require(dbPath);
require.cache[dbPath].exports = new Proxy({
  upsertCustomer: async (c) => ({ id: 1, ...c }),
  createOrder: async (o) => ({ id: proximoId++, status: 'pending', ...o, order_type: o.orderType, total: o.total }),
  createCashPayment: async (p) => ({ ...p, status: 'cash_due' }),
  createZellePayment: async (p) => ({ ...p, status: 'pending' }),
}, { get: (alvo, k) => alvo[k] || (async () => null) });
const paraEquipe = [];
require(`${PROJECT}/src/bot/notify`).send = async (tel, msg) => { if (tel === '18573531025') paraEquipe.push(msg); return true; };
const impressos = [];
const fila = require(`${PROJECT}/src/services/printqueue`);
fila.enfileirar = ({ gerar, descricao }) => { impressos.push({ descricao, pagina: gerar() }); return 'avulso:x'; };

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
      if (pedido.nome === 'pergunta_cadastrada') return { texto: JSON.stringify({ numero: /zelle/i.test(pedido.mensagens[0].content.split('Mensagem do cliente:')[1]) ? 1 : null }), concluida: true, uso: { tokensIn: 1, tokensOut: 1 } };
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
require(`${PROJECT}/src/services/perguntas`).usar([
  { id: 'qzelle', pergunta: 'Qual é o Zelle?', resposta: 'Nosso Zelle: (857) 000-0000 — Point Burger', ativa: true },
]);
let n = 0;
let tel = '';
async function falar(texto, leitura = {}, novo = false) {
  if (novo || !tel) tel = `155577991${String(++n).padStart(2, '0')}`;
  proxima = leitura;
  const saidas = [];
  await router.route(tel, texto, async (t) => saidas.push(t));
  return { r: saidas.join('\n---\n'), s: session.get(tel) };
}
async function pedido(pagamento) {
  await falar('Boa noite', {}, true);
  await falar('1 x tudo', { itens: [X('x_tudo', 1, '1 x tudo')] });
  await falar('retirada', { entrega: 'retirada' });
  await falar('Ana', { nome: 'Ana' });
  await falar(pagamento);
  return falar('sim');
}

(async () => {
  // #1435 (13/12): "Já estou a caminho" depois do pedido fechado.
  let { s } = await pedido('cash');
  checar(s.state === 'ORDER_COMPLETE', 'pedido em cash fechado');
  impressos.length = 0; paraEquipe.length = 0;
  let { r } = await falar('Já estou a caminho');
  checar(/Ok! 👍 Seu pedido \*#\d+\* está com a equipe\./.test(r), '"Já estou a caminho": "Ok! 👍"');
  checar(!impressos.length && !paraEquipe.length, '   sem papel e sem equipe');
  ({ r } = await falar('cheguei, to aqui fora'));
  checar(!impressos.length && /Ok! 👍/.test(r), '"cheguei, to aqui fora": idem');

  // Chegada junto com pedido de mudança continua observação.
  ({ r } = await falar('a caminho, sem cebola por favor'));
  checar(impressos.length === 1 && /Anotei e passei/.test(r), '"a caminho, sem cebola": continua impresso');

  // #1448 (15/12): "Qual é o zelle" está nas perguntas do painel.
  ({ s } = await pedido('zelle'));
  impressos.length = 0; paraEquipe.length = 0;
  ({ r } = await falar('Qual é o zelle'));
  checar(/Nosso Zelle: \(857\) 000-0000/.test(r), '"Qual é o zelle": resposta cadastrada no painel');
  checar(!impressos.length && !paraEquipe.length && !/Anotei/.test(r), '   sem papel e sem equipe');

  // O resto continua como antes.
  ({ r } = await falar('Entregar apenas as 11:00 por favor'));
  checar(impressos.length === 1 && paraEquipe.length === 1 && /Anotei e passei/.test(r), 'observação de verdade: equipe + papel, como antes');

  console.log('\n\x1b[32mposfechadotest: tudo passou.\x1b[0m');
  process.exit(0);
})().catch((err) => {
  console.error(`\x1b[31m   FALHOU: ${err.stack || err.message}\x1b[0m`);
  process.exit(1);
});
