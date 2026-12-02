/**
 * 01/12: "Oka" abriu a conversa e ouviu "Não entendi"; "Ola" em seguida também.
 * Saudação com pedido junto (mesma linha ou quebra de linha) continua anotando.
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

const dbPath = require.resolve(`${PROJECT}/src/db/queries`);
require(dbPath);
require.cache[dbPath].exports = new Proxy({}, { get: () => async () => null });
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
  if (novo || !tel) tel = `155577990${String(++n).padStart(2, '0')}`;
  proxima = leitura;
  const saidas = [];
  await router.route(tel, texto, async (t) => saidas.push(t));
  return { r: saidas.join('\n---\n'), s: session.get(tel) };
}
const NAO = /Não entendi/;
const O_QUE = /O que vai querer hoje\?/;

(async () => {
  // A conversa de 01/12.
  let { r, s } = await falar('Oka', {}, true);
  checar(!NAO.test(r) && O_QUE.test(r), '"Oka" abrindo a conversa: "O que vai querer hoje?", sem "Não entendi"');
  checar(!s.primeiraMensagem, '   a marca de primeira mensagem não fica na sessão');
  ({ r } = await falar('Ola'));
  checar(/Olá! 😊/.test(r) && O_QUE.test(r) && !NAO.test(r), '"Ola" logo depois: "Olá!" e "O que vai querer hoje?"');
  ({ r, s } = await falar('Xtudo', { itens: [X('x_tudo', 1, 'Xtudo')] }));
  checar(s.cart.length === 1, '"Xtudo": anotado');
  ({ r } = await falar('Boa noite'));
  checar(/Olá! 😊/.test(r) && /Entrega ou retirada\?/.test(r) && !NAO.test(r) && !O_QUE.test(r),
    '"Boa noite" com pedido em andamento: "Olá!" e a pergunta da etapa');
  ({ r } = await falar('asdfgh'));
  checar(/Entrega ou retirada\?/.test(r) && !/Olá! 😊/.test(r), 'texto sem sentido no meio: segue como antes (sem "Olá!")');

  // Saudação + pedido: continua anotando, sem a pergunta nova.
  ({ r, s } = await falar('Boa noite, 2 x tudo', { itens: [X('x_tudo', 2, '2 x tudo')] }, true));
  checar(s.cart.length === 1 && s.cart[0].qty === 2 && /Anotei/.test(r) && !O_QUE.test(r), '"Boa noite, 2 x tudo" na mesma linha: anota');
  ({ r, s } = await falar('Boa noite\n2 x tudo', { itens: [X('x_tudo', 2, '2 x tudo')] }, true));
  checar(s.cart.length === 1 && s.cart[0].qty === 2 && /Anotei/.test(r) && !O_QUE.test(r), '"Boa noite" + quebra de linha + "2 x tudo": anota');
  ({ r, s } = await falar('boa noite, mais 1 x tudo', { itens: [X('x_tudo', 1, 'mais 1 x tudo')] }));
  checar(s.cart.reduce((t, l) => t + l.qty, 0) === 3 && !/Olá! 😊/.test(r), '"boa noite, mais 1 x tudo" no meio: anota, sem "Olá!"');

  // Saudação pura na primeira mensagem: as boas-vindas de sempre.
  ({ r } = await falar('Olá boa noite', {}, true));
  checar(O_QUE.test(r) && !NAO.test(r) && !/Olá! 😊/.test(r), '"Olá boa noite" como primeira mensagem: boas-vindas de sempre');

  // Texto sem sentido depois do começo: "Não entendi", como antes.
  await falar('Boa noite', {}, true);
  ({ r } = await falar('asdfgh'));
  checar(NAO.test(r), 'texto sem sentido depois do começo, sem pedido: "Não entendi", como antes');

  console.log('\n\x1b[32msaudacaomeiotest: tudo passou.\x1b[0m');
  process.exit(0);
})().catch((err) => {
  console.error(`\x1b[31m   FALHOU: ${err.stack || err.message}\x1b[0m`);
  process.exit(1);
});
