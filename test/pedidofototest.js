/**
 * "Tem foto do X Tudão?" no WhatsApp: a foto do painel, só quando o cliente
 * pede, sem mexer no pedido (dono, 26/12/2026).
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
const FOTO = Buffer.from('jpeg-de-mentira');
const comFoto = { getFotos: async () => [{ item_id: 'x_tudao', versao: 'v1' }, { item_id: 'x_tudo', versao: 'v2' }], getFoto: async () => FOTO };
require.cache[dbPath].exports = new Proxy(comFoto, { get: (o, k) => o[k] || (async () => null) });
require(`${PROJECT}/src/bot/notify`).send = async () => true;

const VAZIA = {
  itens: [], ambiguos: [], correcoes: [], refazer_lista: false, concluiu_itens: false,
  entrega: null, cidade: null, endereco: null, nome: null, pagamento: null, troco: null,
  confirma_resumo: null, pergunta: null, cancelar: false,
};
let proxima = VAZIA;
let leituras = 0;
const provPath = require.resolve(`${PROJECT}/src/ai/provider`);
const provReal = require(provPath);
require.cache[provPath].exports = {
  ...provReal,
  habilitada: () => true, getProviderName: () => 'mistral', getModelo: () => 'mistral-small-latest', leitora: () => null,
  get: () => ({
    extrair: async (pedido) => {
      leituras += 1;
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


const fotos = require(`${PROJECT}/src/services/fotos`);
const pf = require(`${PROJECT}/src/services/pedido-foto`);
const imagens = [];
let falhar = false;
require(`${PROJECT}/src/bot/notify`).sendImage = async (phone, o) => { if (falhar) return false; imagens.push({ phone, ...o }); return true; };
const pedir = async (texto, leitura, novo) => { imagens.length = 0; leituras = 0; return falar(texto, leitura, novo); };

(async () => {
  await fotos.carregar();
  let x = await pedir('tem foto do x tudão?', {}, true);
  checar(imagens.length === 1 && imagens[0].phone === tel && imagens[0].buffer.equals(FOTO), 'pediu a foto do X Tudão: manda uma foto, para ele');
  checar(/\*X Tud[ãa]o\* — \$\d+\.\d\d/.test(imagens[0].caption) && x.r === '', '   legenda com nome e preço, sem outro texto → ' + imagens[0].caption.split('\n')[0]);
  checar(leituras === 0 && !x.s.cart.length, '   sem IA e sem nada no carrinho');

  for (const f of ['me manda a foto do xtudao', 'queria ver uma foto do x-tudao por favor', 'Foto do X tudão', 'vc pode mandar foto do x tudao', 'quero ver a foto do x tudao', 'boa noite, vcs tem foto do tudao?', 'can you send me a picture of the x tudao', 'tienes foto del x tudao?']) {
    await pedir(f, {}, true);
    checar(imagens.length === 1 && /Tud[ãa]o/.test(imagens[0].caption), '"' + f + '"');
  }
  await pedir('tem foto do x tudo e do x tudao?', {}, true);
  checar(imagens.length === 2, 'dois produtos: duas fotos');

  x = await pedir('tem foto do x burger?', {}, true);
  checar(!imagens.length && /Ainda não tenho foto de \*X Burger\*/.test(x.r) && /\$\d/.test(x.r), 'produto sem foto: avisa e manda preço e descrição');
  falhar = true;
  x = await pedir('tem foto do x tudao?', {}, true);
  checar(/\*X Tud[ãa]o\* — \$/.test(x.r), 'WhatsApp recusou a imagem: responde em texto'); falhar = false;

  // Sem dizer o produto.
  x = await pedir('tem foto?', {}, true);
  checar(/De qual produto/.test(x.r) && !imagens.length, '"tem foto?": pergunta de qual');
  x = await pedir('x tudão');
  checar(imagens.length === 1 && !x.s.cart.length, '   "x tudão" em seguida: manda a foto, não vira pedido');
  x = await pedir('1 x tudao', { itens: [X('x_tudao', 1, '1 x tudao')] });
  checar(!imagens.length && x.s.cart.length === 1, '   depois "1 x tudao" é pedido normal');

  // No meio do pedido.
  const antes = JSON.stringify([x.s.cart, x.s.state]);
  x = await pedir('tem foto do x tudo?');
  checar(imagens.length === 1 && JSON.stringify([x.s.cart, x.s.state]) === antes, 'no meio do pedido: manda a foto e o pedido fica igual');
  x = await pedir('tem foto?'); x = await pedir('mais 1 x burger', { itens: [X('x_burger', 1, 'mais 1 x burger')] });
  checar(!imagens.length && x.s.cart.length === 2, 'ignorou "De qual produto?" e pediu: o pedido entra');

  // Só quando pede.
  x = await pedir('quero 1 x tudao', { itens: [X('x_tudao', 1, 'quero 1 x tudao')] }, true);
  checar(!imagens.length && x.s.cart.length === 1, 'pedir o lanche não manda foto');
  x = await pedir('quero 2 x tudao, tem foto?', { itens: [X('x_tudao', 2, 'quero 2 x tudao')] }, true);
  checar(!imagens.length && x.s.cart.length === 1, 'pedido com foto na mesma mensagem: o pedido não se perde');
  for (const f of ['vou mandar a foto do comprovante', 'mandei a foto', 'recebeu a foto?', 'posso enviar a foto?', 'tem foto do cardapio?', 'o x tudo veio errado, tem foto', 'quero um x tudo', 'x tudao', 'qual o zelle?', 'manda um x tudao e a foto dele', 'vcs fazem entrega?', 'o que vem no x tudao?', 'a foto nao abriu'])
    checar(!pf.ehPedidoDeFoto(f), 'não é pedido de foto: "' + f + '"');
  for (const f of ['eu gostaria de ver a foto do x tudao', 'vc pode me mandar uma foto do x tudao por favor'])
    checar(pf.ehPedidoDeFoto(f), 'frase educada: "' + f + '"');
  const inicio = Date.now();
  for (const p of ['quero ', 'me ver ', 'eu quero ver a ', 'pode mandar ']) { pf.ehPedidoDeFoto('tem foto ' + p.repeat(20)); pf.ehPedidoDeFoto('tem foto ' + p.repeat(5000)); }
  checar(Date.now() - inicio < 200, 'mensagem longa e repetida não trava o bot');
  console.log('\npedidofototest: tudo certo');
  process.exit(0);
})().catch((e) => { console.error('\x1b[31mFALHOU:', e.message, '\x1b[0m'); process.exit(1); });
