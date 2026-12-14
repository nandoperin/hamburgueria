/**
 * "Vcs faz entrega em medefod?" (13/12, 18573286963): perguntou de uma cidade
 * e recebeu a lista inteira. Agora: sim com a taxa, ou "ainda não entregamos".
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
  if (novo || !tel) { tel = `155577990${String(++n).padStart(2, '0')}`; vazao.zerar?.(); }
  proxima = leitura;
  const saidas = [];
  await router.route(tel, texto, async (t) => saidas.push(t));
  return { r: saidas.join('\n---\n'), s: session.get(tel) };
}

(async () => {
  // A conversa de 13/12.
  await falar('Olá boa noite', {}, true);
  let { r } = await falar('Vcs faz entrega em medefod?', { cidade: 'medefod', pergunta: 'cidades' });
  checar(/Sim! 🛵 Entregamos em \*Medford\*, taxa de \$7\.00\./.test(r), '"medefod": sim, Medford com a taxa');
  checar(!/Everett/.test(r), '   sem a lista inteira');
  checar(/O que vai querer/.test(r), '   e já convida para o pedido');

  await falar('Olá', {}, true);
  ({ r } = await falar('entregam em Boston?', { cidade: 'Boston', pergunta: 'cidades' }));
  checar(/Ainda não entregamos em Boston\. Atendemos: Everett, Chelsea, Malden, Medford\./.test(r), 'Boston: ainda não, com as cidades atendidas');
  checar(/retirar no balcão/.test(r), '   e oferece a retirada');

  await falar('Olá', {}, true);
  ({ r } = await falar('quais cidades vocês entregam?', { pergunta: 'cidades' }));
  checar(/Entregamos nestas cidades:/.test(r) && /• Medford — \$7\.00/.test(r), 'sem cidade na pergunta: a lista de sempre');

  // A leitora devolveu uma cidade que não está escrita: não inventa.
  await falar('Olá', {}, true);
  ({ r } = await falar('vocês entregam aí?', { cidade: 'Medford', pergunta: 'cidades' }));
  checar(/Entregamos nestas cidades:/.test(r), 'cidade que não está na mensagem: lista, sem "sim" inventado');

  // Com lanche no carrinho: sim, e segue para o endereço.
  await falar('Olá', {}, true);
  await falar('1 x tudo', { itens: [X('x_tudo', 1, '1 x tudo')] });
  let s;
  ({ r, s } = await falar('entrega em Malden?', { cidade: 'Malden', pergunta: 'cidades' }));
  checar(/Entregamos em \*Malden\*/.test(r) && !/O que vai querer/.test(r), 'com item no carrinho: sim, sem "o que vai querer"');
  checar(s.orderType === 'delivery' && s.city?.id === 'malden' && /endere/i.test(r), '   e pede o endereço');

  // Taxa para uma cidade.
  await falar('Olá', {}, true);
  ({ r } = await falar('quanto é a entrega pra Everett?', { cidade: 'Everett', pergunta: 'taxa_entrega' }));
  checar(/Entregamos em \*Everett\*, taxa de \$5\.00/.test(r), 'taxa para Everett: responde só Everett');

  // Só retirada no painel: continua o aviso de retirada.
  require('./comentrega').desligar();
  await falar('Olá', {}, true);
  ({ r } = await falar('entregam em Medford?', { cidade: 'Medford', pergunta: 'cidades' }));
  checar(/retirada no balcão/.test(r) && !/Entregamos em/.test(r), 'só retirada: o aviso de sempre');

  console.log('\n\x1b[32mentregacidadetest: tudo passou.\x1b[0m');
  process.exit(0);
})().catch((err) => {
  console.error(`\x1b[31m   FALHOU: ${err.stack || err.message}\x1b[0m`);
  process.exit(1);
});
