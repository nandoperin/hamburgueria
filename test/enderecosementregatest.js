/**
 * 13/12 (17816581376): "Quero 1X tudo e uma coca", depois "267 highland ave"
 * e "Malden" sem escrever "entrega". O tipo ficou em branco, a cidade foi
 * descartada e o pedido nunca foi criado — o cliente pagou pelo Zelle.
 * Endereço ou cidade atendida, com o tipo em aberto, já vale como entrega.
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
  createOrder: async (o) => { const p = { id: 1500 + criados.length, status: 'pending', ...o, order_type: o.orderType, total: o.total }; criados.push(p); return p; },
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
const vazao = require(`${PROJECT}/src/bot/vazao`);

function checar(cond, msg) {
  if (!cond) throw new Error(msg);
  console.log(`\x1b[32m   OK: ${msg}\x1b[0m`);
}
const X = (produto, qtd, trecho) => ({ produto, qtd, sem: [], com: [], salsicha: null, ponto_bife: null,
  ponto_bacon: null, maionese_a_parte: false, trecho });
let n = 0;
let tel = '';
async function falar(texto, leitura = {}, novo = false) {
  if (novo || !tel) { tel = `155577988${String(++n).padStart(2, '0')}`; vazao.zerar?.(); }
  proxima = leitura;
  const saidas = [];
  await router.route(tel, texto, async (t) => saidas.push(t));
  return { r: saidas.join('\n---\n'), s: session.get(tel) };
}

(async () => {
  // A conversa de 13/12, com o que a leitora devolveu de verdade.
  await falar('Boa noite', {}, true);
  await falar('Quero 1X tudo e uma coca', { itens: [X('x_tudo', 1, '1X tudo'), X('coca_cola', 1, 'uma coca')] });
  let { s } = await falar('267 highland ave', { entrega: 'entrega', endereco: '267 highland ave' });
  checar(s.orderType === 'delivery', 'endereço sem a palavra "entrega": vira entrega');
  checar(s.address === '267 highland ave', '   e guarda o endereço');
  ({ s } = await falar('Malden', { cidade: 'Malden' }));
  checar(s.city?.id === 'malden', '"Malden" sozinho depois: a cidade fica (antes era descartada)');
  await falar('Guilherme', { nome: 'Guilherme' });
  ({ s } = await falar('cash'));
  checar(s.state === 'CONFIRM', 'chega ao resumo sem perguntar entrega ou retirada');
  await falar('sim');
  checar(criados.length === 1 && criados[0].orderType === 'delivery', 'confirma: pedido de entrega criado');

  // Só a cidade, sem endereço nem "entrega": também é entrega, e pede o endereço.
  await falar('Boa noite', {}, true);
  await falar('1 x tudo', { itens: [X('x_tudo', 1, '1 x tudo')] });
  let r;
  ({ r, s } = await falar('Malden', { cidade: 'Malden' }));
  checar(s.orderType === 'delivery' && s.city?.id === 'malden', 'só a cidade atendida: entrega em Malden');
  checar(/endere/i.test(r), '   e pede o endereço');

  // Cidade que a loja não atende não decide nada sozinha.
  await falar('Boa noite', {}, true);
  await falar('1 x tudo', { itens: [X('x_tudo', 1, '1 x tudo')] });
  ({ s } = await falar('Boston', { cidade: 'Boston' }));
  checar(!s.orderType, 'cidade fora da área: o tipo continua em aberto');

  // Retirada já escolhida não vira entrega por causa de um endereço.
  await falar('Boa noite', {}, true);
  await falar('1 x tudo', { itens: [X('x_tudo', 1, '1 x tudo')] });
  await falar('retirada', { entrega: 'retirada' });
  ({ s } = await falar('267 highland ave', { endereco: '267 highland ave' }));
  checar(s.orderType === 'pickup', 'já era retirada: o endereço não troca para entrega');

  // Carrinho vazio: endereço não cria entrega.
  await falar('Boa noite', {}, true);
  ({ s } = await falar('267 highland ave', { endereco: '267 highland ave' }));
  checar(!s.orderType, 'sem item no carrinho: nada muda');

  // Modo só retirada: endereço não liga a entrega.
  require('./comentrega').desligar();
  await falar('Boa noite', {}, true);
  await falar('1 x tudo', { itens: [X('x_tudo', 1, '1 x tudo')] });
  ({ s } = await falar('267 highland ave Malden', { endereco: '267 highland ave', cidade: 'Malden' }));
  checar(s.orderType !== 'delivery', 'sem entrega no painel: não vira entrega');

  console.log('\n\x1b[32menderecosementregatest: tudo passou.\x1b[0m');
  process.exit(0);
})().catch((err) => {
  console.error(`\x1b[31m   FALHOU: ${err.stack || err.message}\x1b[0m`);
  process.exit(1);
});
