/**
 * Pedido #1365 (10/12): "Entregar apenas às 11:00" depois de fechar o pedido
 * recebia a frase pronta e a equipe nunca soube; "Cobrar separado" sumia.
 * Agora: equipe no WhatsApp + papel na cozinha com o número do pedido.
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
  if (novo || !tel) tel = `155577988${String(++n).padStart(2, '0')}`;
  proxima = leitura;
  const saidas = [];
  await router.route(tel, texto, async (t) => saidas.push(t));
  return { r: saidas.join('\n---\n'), s: session.get(tel) };
}
async function pedidoCash(extraAntes) {
  await falar('Boa noite', {}, true);
  if (extraAntes) await falar(extraAntes.texto, extraAntes.leitura || {});
  await falar('1 x tudo', { itens: [X('x_tudo', 1, '1 x tudo')] });
  await falar('retirada', { entrega: 'retirada' });
  await falar('Ana', { nome: 'Ana' });
  await falar('cash');
  return falar('sim');
}
const espera = () => new Promise((r) => setImmediate(r));

(async () => {
  // Pedido fechado (cash): a conversa de 10/12.
  let { s } = await pedidoCash();
  const id = s.orderId;
  checar(s.state === 'ORDER_COMPLETE' && id === 1365, 'pedido #1365 fechado');
  paraEquipe.length = 0; impressos.length = 0;

  let { r } = await falar('Entregar apenas as 11:00 por favor');
  checar(r.includes('Anotei e passei para a equipe do pedido *#1365*: "Entregar apenas as 11:00 por favor"'), '"Entregar apenas às 11:00": "Anotei e passei para a equipe"');
  checar(paraEquipe.length === 1 && /PEDIDO #1365/.test(paraEquipe[0]) && /Entregar apenas as 11:00/.test(paraEquipe[0]), '   a equipe recebe com o número do pedido');
  checar(impressos.length === 1 && /OBSERVACAO/.test(impressos[0].pagina) && /PEDIDO #1365/.test(impressos[0].pagina) &&
    /Entregar apenas as 11:00/.test(impressos[0].pagina) && /Cliente: Ana/.test(impressos[0].pagina), '   e sai impresso na cozinha com o número do pedido');

  ({ r } = await falar('Entregar apenas as 11:00 por favor'));
  checar(/Já passei para a equipe do pedido \*#1365\*/.test(r) && impressos.length === 1 && paraEquipe.length === 1, 'a mesma frase de novo: "já passei", sem imprimir outra vez');
  ({ r } = await falar('!!!!!'));
  checar(/Já passei para a equipe/.test(r) && impressos.length === 1, '"!!!!!" logo depois: "já passei", sem imprimir');

  ({ r } = await falar('Muito obrigado bem'));
  checar(!/Anotei/.test(r) && impressos.length === 1 && paraEquipe.length === 1, '"Muito obrigado bem": resposta de sempre, sem papel nem equipe');
  ({ r } = await falar('Perdão qualquer coisa'));
  checar(!/Anotei/.test(r) && impressos.length === 1, '"Perdão qualquer coisa": idem');

  ({ r } = await falar('coloca maionese verde extra no meu pedido'));
  checar(/Anotei e passei para a equipe do pedido \*#1365\*/.test(r) && impressos.length === 2, 'outra observação: segunda página impressa');

  // Teto por pedido (revisão de segurança, 13/12): mensagens diferentes em
  // sequência não viram folha atrás de folha nem aviso atrás de aviso.
  impressos.length = 0; paraEquipe.length = 0;
  // O anti-spam do bot (vazao) cala a 9ª mensagem seguida; zerado aqui para
  // provar o teto sozinho.
  const vazao = require(`${PROJECT}/src/bot/vazao`);
  for (let i = 1; i <= 12; i += 1) { vazao.zerar(); ({ r } = await falar(`observação número ${'abcdefghijklmn'[i]}`)); }
  // #1365 já tinha 2 folhas e 2 avisos: até 5 folhas e 10 avisos no total.
  checar(impressos.length === 3, `no máximo ${5} folhas por pedido (saíram mais 3, total 5)`);
  checar(paraEquipe.length === 8, `no máximo ${10} avisos à equipe por pedido (mais 8, total 10)`);
  checar(/Já passei para a equipe do pedido \*#1365\*/.test(r), '   acima do teto: só "já passei"');

  // Pedido de Zelle esperando comprovante (PAYMENT_PENDING).
  await falar('Boa noite', {}, true);
  await falar('1 x tudo', { itens: [X('x_tudo', 1, '1 x tudo')] });
  await falar('retirada', { entrega: 'retirada' });
  await falar('Bia', { nome: 'Bia' });
  await falar('zelle');
  ({ s } = await falar('sim'));
  checar(s.state === 'PAYMENT_PENDING' || s.state === 'ORDER_COMPLETE', `pedido Zelle #${s.orderId} fechado`);
  impressos.length = 0;
  ({ r } = await falar('vou buscar as 9 da noite'));
  checar(r.includes(`do pedido *#${s.orderId}*`) && impressos.length === 1, 'pedido do Zelle: observação também vai para a equipe e a impressora');

  // "Cobrar separado" durante a montagem: sai com o número quando o pedido nasce.
  paraEquipe.length = 0; impressos.length = 0;
  const { r: rMontagem } = await falar('Boa noite', {}, true).then(() => falar('Cobrar separado por favor'));
  checar(/Anotei: "Cobrar separado por favor"\. Passo para a equipe junto com o pedido\./.test(rMontagem) && !impressos.length,
    '"Cobrar separado" na montagem: anotado, ainda sem papel (não há número)');
  await falar('1 x tudo', { itens: [X('x_tudo', 1, '1 x tudo')] });
  await falar('retirada', { entrega: 'retirada' });
  await falar('Cris', { nome: 'Cris' });
  await falar('cash');
  ({ s } = await falar('sim'));
  await espera(); await espera();
  checar(impressos.length === 1 && new RegExp(`PEDIDO #${s.orderId}`).test(impressos[0].pagina) && /Cobrar separado/.test(impressos[0].pagina),
    `   pedido #${s.orderId} criado: a observação sai impressa com o número`);
  checar(paraEquipe.some((m) => new RegExp(`PEDIDO #${s.orderId}`).test(m) && /Cobrar separado/.test(m)), '   e vai para a equipe');

  // "Zelle cada um" também.
  await falar('Boa noite', {}, true);
  ({ r } = await falar('Zelle cada um', { pagamento: 'zelle' }));
  checar(/Anotei: "Zelle cada um"/.test(r), '"Zelle cada um": anotado');

  console.log('\n\x1b[32mobservacaotest: tudo passou.\x1b[0m');
  process.exit(0);
})().catch((err) => {
  console.error(`\x1b[31m   FALHOU: ${err.stack || err.message}\x1b[0m`);
  process.exit(1);
});
