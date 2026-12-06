/**
 * 03–05/12: perguntas que foram para a equipe sem precisar.
 *  - "no total ficar quantos?", "ficou 34 então?", "Cuánto es" depois de fechar
 *    o pedido (conversa nova, carrinho vazio): o total do último pedido;
 *  - "Olá boa noite!!" lida como pergunta: "Olá!", sem equipe;
 *  - "2 litros ?": o aviso de só lata basta, sem equipe.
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

let ultimoPedido = null;
const dbPath = require.resolve(`${PROJECT}/src/db/queries`);
require(dbPath);
require.cache[dbPath].exports = new Proxy({
  getOrdersByPhone: async () => (ultimoPedido ? [ultimoPedido] : []),
}, { get: (alvo, k) => alvo[k] || (async () => null) });
const paraEquipe = [];
require(`${PROJECT}/src/bot/notify`).send = async (tel, msg) => { if (tel === '18573531025') paraEquipe.push(msg); return true; };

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

function checar(cond, msg) {
  if (!cond) throw new Error(msg);
  console.log(`\x1b[32m   OK: ${msg}\x1b[0m`);
}
const X = (produto, qtd, trecho) => ({ produto, qtd, sem: [], com: [], salsicha: null, ponto_bife: null,
  ponto_bacon: null, maionese_a_parte: false, trecho });
let n = 0;
let tel = '';
async function falar(texto, leitura = {}, novo = false) {
  if (novo || !tel) tel = `155577989${String(++n).padStart(2, '0')}`;
  proxima = leitura;
  const saidas = [];
  await router.route(tel, texto, async (t) => saidas.push(t));
  return saidas.join('\n---\n');
}

(async () => {
  const meiaHora = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  ultimoPedido = { id: 1288, status: 'paid', total: 34, delivery_fee: 7, created_at: meiaHora };

  // As frases reais, numa conversa nova depois do pedido.
  for (const frase of ['Ok então no total ficar quantos ?', 'No caso ficou 34 então ?', 'Cuánto es de dinero Yenny', 'qual o valor do meu pedido?']) {
    paraEquipe.length = 0;
    await falar('Boa noite', {}, true);
    const r = await falar(frase, { pergunta: 'outra' });
    checar(r.includes('Seu pedido *#1288* ficou em *$34.00* (já com $7.00 de entrega).') && paraEquipe.length === 0,
      `"${frase}": total do último pedido, sem a equipe`);
  }
  ultimoPedido = { id: 1290, status: 'cash_due', total: 20, delivery_fee: 0, created_at: meiaHora };
  await falar('Boa noite', {}, true);
  let r = await falar('quanto ficou?', { pergunta: 'outra' });
  checar(r.includes('Seu pedido *#1290* ficou em *$20.00*.') && !/de entrega/.test(r), 'retirada: total sem a parte da entrega');

  // Pedido velho ou cancelado: segue para a equipe, como antes.
  ultimoPedido = { id: 1, status: 'paid', total: 10, delivery_fee: 0, created_at: new Date(Date.now() - 8 * 3600e3).toISOString() };
  paraEquipe.length = 0;
  await falar('Boa noite', {}, true);
  r = await falar('quanto ficou?', { pergunta: 'outra' });
  checar(!/Seu pedido \*#1\*/.test(r) && paraEquipe.length === 1, 'pedido de mais de 6 horas: não responde, vai para a equipe');
  ultimoPedido = { id: 2, status: 'cancelled', total: 10, delivery_fee: 0, created_at: meiaHora };
  paraEquipe.length = 0;
  await falar('Boa noite', {}, true);
  r = await falar('quanto ficou?', { pergunta: 'outra' });
  checar(!/Seu pedido \*#2\*/.test(r) && paraEquipe.length === 1, 'pedido cancelado: não responde, vai para a equipe');

  // Com carrinho: as frases novas mostram o resumo de agora.
  ultimoPedido = null;
  await falar('Boa noite', {}, true);
  await falar('2 x tudo', { itens: [X('x_tudo', 2, '2 x tudo')] });
  r = await falar('no total ficar quantos?', { pergunta: 'outra' });
  checar(/Seu pedido até agora:/.test(r) && r.includes('*Total: $40.00*'), 'com carrinho: "no total ficar quantos?" mostra o resumo');
  r = await falar('quanto custa o x burger?', { pergunta: 'outra' });
  checar(!/Seu pedido até agora/.test(r), '"quanto custa o x burger?": continua não sendo o total');

  // Saudação lida como pergunta, no meio da conversa.
  paraEquipe.length = 0;
  r = await falar('Olá boa noite!!', { pergunta: 'outra' });
  checar(/Olá! 😊/.test(r) && /Entrega ou retirada\?/.test(r) && paraEquipe.length === 0, '"Olá boa noite!!" marcada como pergunta: "Olá!", sem a equipe');

  // "Um refri 2 litros" e logo depois "2 litros ?" (0349, 05/12): só lata basta.
  paraEquipe.length = 0;
  await falar('Boa noite', {}, true);
  r = await falar('Um refri 2 litros', {});
  checar(/lata/i.test(r), '"Um refri 2 litros": aviso de só lata, como antes');
  r = await falar('2 litros ?', { pergunta: 'outra' });
  checar(/lata/i.test(r) && paraEquipe.length === 0, '   "2 litros ?" logo depois: o aviso de novo, sem a equipe');
  await falar('Boa noite', {}, true);
  r = await falar('2 litros ?', { pergunta: 'outra' });
  checar(!/lata/i.test(r), '"2 litros ?" sem falar de bebida antes: sem o aviso (pode não ser refrigerante)');

  console.log('\n\x1b[32mtotalpedidotest: tudo passou.\x1b[0m');
  process.exit(0);
})().catch((err) => {
  console.error(`\x1b[31m   FALHOU: ${err.stack || err.message}\x1b[0m`);
  process.exit(1);
});
