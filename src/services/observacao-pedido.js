const log = require('../log');
const notify = require('../bot/notify');
const { t } = require('../i18n');

/**
 * Observação do cliente sobre o pedido (dono, 13/12/2026).
 *
 * Pedido #1365 (10/12): depois de fechar, a cliente escreveu três vezes
 * "Entregar apenas às 11:00 por favor" e recebeu sempre a mesma frase pronta
 * ("o pedido já foi confirmado… digite 0"); a equipe nunca soube. Agora, com o
 * pedido fechado, o que não é só agradecimento:
 *   - vai para a equipe pelo WhatsApp, com o número do pedido;
 *   - sai impresso na cozinha com o número do pedido;
 *   - o cliente ouve "Anotei e passei para a equipe".
 *
 * "Cobrar separado" / "cada um paga" durante a montagem fica guardado na
 * sessão e segue para a equipe e para a impressora quando o pedido é criado.
 */

const JANELA_MS = 60 * 60 * 1000;
const MAX_TEXTO = 300;

// Teto por pedido, contra quem manda mensagem atrás de mensagem (revisão de
// segurança, 13/12): até 3 folhas na cozinha (dono, 14/12: mais que isso já é
// reclamação, não alteração); depois só o WhatsApp da equipe,
// até 10; acima disso, só "já passei". Por número do pedido, não por sessão —
// a sessão expira e o contador não pode recomeçar com ela.
const MAX_IMPRESSAS = 3;
const MAX_AVISOS = 10;
const porPedido = new Map();

function contagem(pedidoId) {
  if (!porPedido.has(pedidoId)) {
    if (porPedido.size > 500) porPedido.delete(porPedido.keys().next().value);
    porPedido.set(pedidoId, { impressas: 0, avisos: 0 });
  }
  return porPedido.get(pedidoId);
}

// Só cortesia: continua com a resposta de sempre, sem papel na cozinha.
const CORTESIA = new RegExp('^(?:(?:' + [
  'ok', 'okay', 'okey', 'oka', 'oky', 'blz', 'beleza', 'obrigad[oa]s?', 'muito obrigad[oa]', 'obg', 'brigad[oa]',
  'valeu', 'vlw', 'show', 'top', 'perfeito', 'certo', 'certinho', 'combinado', 'entendi', 'ta bom', 'tabom',
  'ta otimo', 'otimo', 'sim', 'isso', 'tchau', 'ate mais', 'ate logo', 'boa noite', 'bom dia', 'boa tarde',
  'otima noite', 'otimo dia', 'amem', 'deus abencoe', 'perdao', 'desculpa', 'desculpe', 'qualquer coisa',
  'bem', 'ta', 'tudo bem', 'tudo certo', 'thanks', 'thank you', 'gracias', 'de nada', 'abracos?', 'beijos?',
  'pra voce tambem', 'pra vc tambem', 'igualmente', 'tmj',
].join('|') + ')\\s*)+$');

// "Cobrar separado", "Zelle cada um", "cada um paga o seu" (10/12).
const PAGAR_SEPARADO = /\b(?:(?:cobrar|cobra|cobre|pagar|paga|pagamento|pagamentos|zelle|conta|contas)\s+(?:separad[oa]s?|cada um|individual(?:mente)?)|cada (?:um|uma) (?:paga|pagar|vai pagar|faz o zelle|manda o zelle|o seu)|zelle (?:de |pra |para )?cada um|separar (?:a conta|o pagamento|os pagamentos|as contas))\b/;

// Aviso de chegada (dono, 18/12: "Já estou a caminho" saiu impresso no #1435).
// Só quando a mensagem é SÓ isso (mais cortesia): "a caminho, sem cebola"
// continua sendo observação.
const CHEGADA = new RegExp('\\b(?:' + [
  '(?:eu )?(?:ja )?(?:estou|esta|to|tou|ta|t) (?:a |em |no )?caminho',
  '(?:eu )?(?:ja )?(?:estou|to|tou|t) indo(?: ai| la| buscar| pegar)?',
  '(?:eu )?(?:ja )?(?:estou |to |tou )?chegando(?: ai| la)?',
  '(?:eu )?(?:ja )?cheguei',
  '(?:eu )?(?:ja )?(?:estou|to|tou|t) (?:aqui|ai|ali)(?: (?:fora|na frente|na porta|no carro|embaixo|em frente))?',
  '(?:eu )?(?:ja )?(?:estou )?saindo(?: agora| de casa)?',
  '(?:eu )?chego em \\d+ ?(?:min|minutos|mins)?',
  'a caminho', 'on my way', 'omw', 'i m here', 'im here', 'i am here', 'i m outside', 'im outside',
  'en camino', 'ya llegue', 'llegando', 'ya estoy aqui',
].join('|') + ')\\b', 'g');

function normalizar(texto) {
  return String(texto || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

function ehCortesia(texto) {
  const n = normalizar(texto);
  return !n || CORTESIA.test(n);
}

function ehChegada(texto) {
  const n = normalizar(texto);
  if (!n || !new RegExp(CHEGADA.source).test(n)) return false;
  const resto = n.replace(CHEGADA, ' ').replace(/\s+/g, ' ').trim();
  return !resto || CORTESIA.test(resto);
}

function ehPagarSeparado(texto) {
  return PAGAR_SEPARADO.test(normalizar(texto));
}

function curto(texto) {
  return String(texto || '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXTO);
}

/** Equipe no WhatsApp + papel na cozinha, ambos com o número do pedido. */
async function encaminhar({ pedidoId, phone, cliente, texto }) {
  const conta = contagem(pedidoId);
  if (conta.avisos >= MAX_AVISOS) {
    log.warn({ evt: 'observacao', pedido: pedidoId }, 'teto de observações do pedido: não encaminhada');
    return 'teto';
  }
  const imprimir = conta.impressas < MAX_IMPRESSAS;
  conta.avisos += 1;
  const quem = cliente ? `${cliente} (+${phone})` : `+${phone}`;
  const aviso = require('../texto').paraAdmin(
    `📝 *OBSERVAÇÃO — PEDIDO #${pedidoId}*\n${quem}:\n"${texto}"\n\n` +
      (imprimir ? '_Também saiu impressa na cozinha._' : `_Não impressa: já saíram ${MAX_IMPRESSAS} folhas deste pedido._`)
  );
  const envios = await Promise.all(notify.admins().map((a) => notify.send(a, aviso).catch(() => false)));
  let impresso = false;
  if (imprimir) {
    try {
      const printer = require('./printer');
      impresso = Boolean(require('./printqueue').enfileirar({
        gerar: () => printer.buildObservacao({ pedidoId, cliente, texto }),
        descricao: `observação do #${pedidoId}`,
      }));
      if (impresso) conta.impressas += 1;
    } catch (err) {
      log.error({ evt: 'observacao', pedido: pedidoId, err }, 'falha ao imprimir a observação');
    }
  }
  log.info({ evt: 'observacao', pedido: pedidoId, equipe: envios.some(Boolean), impresso }, 'observação do cliente encaminhada');
  return envios.some(Boolean) || impresso;
}

/**
 * Pedido fechado (PAYMENT_PENDING / ORDER_COMPLETE): trata a mensagem se for
 * observação. Devolve true quando respondeu; false deixa o caminho de sempre.
 */
async function tratarPedidoFechado(sess, texto, send) {
  if (!sess?.orderId) return false;
  const lang = sess.lang || 'pt';
  const n = normalizar(texto);
  const recentes = (sess.observacoes || []).filter((o) => Date.now() - o.em < JANELA_MS);

  // "!!!!!" ou a mesma frase de novo, logo depois: já está com a equipe.
  if (recentes.length && (!n || recentes.some((o) => o.n === n))) {
    await send(t(lang, 'observacao_ja_passada', { order_id: sess.orderId }));
    return true;
  }
  if (ehCortesia(texto)) return false;

  // "Estou a caminho": resposta curta, sem papel nem equipe.
  if (ehChegada(texto)) {
    log.info({ evt: 'observacao', pedido: sess.orderId, motivo: 'chegada' }, 'aviso de chegada: sem imprimir');
    await send(t(lang, 'observacao_chegada', { order_id: sess.orderId }));
    return true;
  }

  // "Qual é o zelle" (#1448, 15/12) estava nas perguntas do painel e saiu
  // impresso. Antes do papel, as perguntas cadastradas (dono, 18/12).
  const cadastrada = await require('./perguntas').escolher(sess, texto);
  if (cadastrada) {
    log.info({ evt: 'observacao', pedido: sess.orderId, pergunta: cadastrada.id }, 'pergunta cadastrada respondida: sem imprimir');
    await send(cadastrada.resposta);
    return true;
  }

  const textoCurto = curto(texto);
  const foi = await encaminhar({ pedidoId: sess.orderId, phone: sess.phone, cliente: sess.name, texto: textoCurto });
  sess.observacoes = [...recentes, { n, em: Date.now() }].slice(-10);
  if (foi === 'teto') {
    await send(t(lang, 'observacao_ja_passada', { order_id: sess.orderId }));
    return true;
  }
  await send(t(lang, foi ? 'observacao_anotada' : 'atendimento_indisponivel', { order_id: sess.orderId, texto: textoCurto }));
  return true;
}

/** Durante a montagem: guarda "cobrar separado" para quando o pedido existir. */
function anotarParaOPedido(sess, texto) {
  const textoCurto = curto(texto);
  const n = normalizar(textoCurto);
  sess.observacoesPendentes = sess.observacoesPendentes || [];
  if (sess.observacoesPendentes.some((o) => normalizar(o) === n)) return false;
  sess.observacoesPendentes.push(textoCurto);
  return true;
}

/** Pedido criado: o que ficou guardado vai para a equipe e para a cozinha. */
async function aoCriarPedido(sess, order) {
  const pendentes = sess?.observacoesPendentes || [];
  sess.observacoesPendentes = [];
  for (const texto of pendentes) {
    await encaminhar({ pedidoId: order.id, phone: sess.phone, cliente: sess.name, texto });
  }
}

module.exports = {
  ehChegada, tratarPedidoFechado, anotarParaOPedido, aoCriarPedido, ehCortesia, ehPagarSeparado, normalizar,
  MAX_IMPRESSAS, MAX_AVISOS };
