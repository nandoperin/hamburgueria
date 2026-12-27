/**
 * "Sem salada" é sem alface E sem tomate (dono). De 23 a 26/12 a leitora
 * mandou só alface e o tomate ficou no lanche. As frases são as dos clientes.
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

const L = (produto, sem, trecho, qtd = 1) => ({ ...X(produto, qtd, trecho), sem });
const alterar = (linha, sem, trecho) => ({ acao: 'alterar', linha, qtd: null, sem, com: [], trecho });
const tirados = (s) => s.cart.map((c) => `${c.productId || c.id}:${[...(c.removed || [])].sort().join('+')}`).join(' | ');
const igual = (s, esperado, msg) => checar(tirados(s) === esperado, `${msg} → ${tirados(s)}`);

(async () => {
  let { s } = await falar('1 xtudao sem salada 1 xtudao sem batata',
    { itens: [L('x_tudao', ['alface'], '1 xtudao sem salada'), L('x_tudao', ['batata_palha'], '1 xtudao sem batata')] }, true);
  igual(s, 'x_tudao:alface+tomate | x_tudao:batata_palha', 'só o lanche da salada perde os dois');

  ({ s } = await falar('1x tudo sem batata \n1x tudo sem salada \n1 hamburgao SEM SALADA', { itens: [
    L('x_tudo', ['batata_palha'], '1x tudo sem batata'), L('x_tudo', ['alface'], '1x tudo sem salada'),
    L('hamburgao', ['alface'], '1 hamburgao SEM SALADA')] }, true));
  igual(s, 'x_tudo:batata_palha | x_tudo:alface+tomate | hamburgao:alface+tomate', 'três lanches em linhas');

  ({ s } = await falar('um hamburgao sem salada e um x tudo sem tomate',
    { itens: [L('hamburgao', ['alface'], 'um hamburgao sem salada'), L('x_tudo', ['tomate'], 'um x tudo sem tomate')] }, true));
  igual(s, 'hamburgao:alface+tomate | x_tudo:tomate', '"sem tomate" do outro não vira sem salada');

  ({ s } = await falar('um x tudo e um hamburgao, os dois sem salada',
    { itens: [L('x_tudo', ['alface'], 'um x tudo'), L('hamburgao', ['alface'], 'um hamburgao')] }, true));
  igual(s, 'x_tudo:alface+tomate | hamburgao:alface+tomate', '"os dois sem salada"');

  ({ s } = await falar('um x tudo sem salada', { itens: [L('x_tudo', [], 'um x tudo')] }, true));
  igual(s, 'x_tudo:alface+tomate', 'a leitora esqueceu: o código tira');
  ({ s } = await falar('um x tudo sem salada e sem milho', { itens: [L('x_tudo', ['alface', 'milho'], 'um x tudo sem salada e sem milho')] }, true));
  igual(s, 'x_tudo:alface+milho+tomate', 'o que mais ele tirou continua');
  ({ s } = await falar('um x tudo sem salada, só tomate', { itens: [L('x_tudo', ['alface'], 'um x tudo sem salada, só tomate')] }, true));
  igual(s, 'x_tudo:alface', '"só tomate": o tomate fica');
  ({ s } = await falar('1 x tudo no salad', { itens: [L('x_tudo', ['alface'], '1 x tudo no salad')] }, true));
  igual(s, 'x_tudo:alface+tomate', 'inglês');

  // Já no carrinho.
  ({ s } = await falar('1 x tudo', { itens: [L('x_tudo', [], '1 x tudo')] }, true));
  ({ s } = await falar('tira a salada', { correcoes: [alterar(s.cart[0].id, ['alface'], 'tira a salada')] }));
  igual(s, 'x_tudo:alface+tomate', '"tira a salada" depois');

  // X Salada é o nome do lanche.
  ({ s } = await falar('1 x salada', { itens: [L('x_salada', [], '1 x salada')] }, true));
  igual(s, 'x_salada:', 'X Salada não perde nada');
  ({ s } = await falar('1 x salada sem salada', { itens: [L('x_salada', ['alface'], '1 x salada sem salada')] }, true));
  igual(s, 'x_salada:alface+tomate', 'X Salada sem salada');
  ({ s } = await falar('1 x tudo sem alface', { itens: [L('x_tudo', ['alface'], '1 x tudo sem alface')] }, true));
  igual(s, 'x_tudo:alface', '"sem alface" continua só alface');

  // Lanche que só leva um dos dois: tira esse, sem aviso de "não leva".
  const tudo = require(`${PROJECT}/src/services/cardapio`).itemById('x_tudo');
  const antes = tudo.modifiers.removable;
  tudo.modifiers.removable = antes.filter((id) => id !== 'alface');
  const { r, s: s2 } = await falar('um x tudo sem salada', { itens: [L('x_tudo', ['alface'], 'um x tudo sem salada')] }, true);
  tudo.modifiers.removable = antes;
  igual(s2, 'x_tudo:tomate', 'só leva tomate: tira o tomate');
  checar(!/não leva/i.test(r), '   sem aviso de "não leva"');
  console.log('\nsemsaladatest: tudo certo');
  process.exit(0);
})().catch((e) => { console.error('\x1b[31mFALHOU:', e.message, '\x1b[0m'); process.exit(1); });
