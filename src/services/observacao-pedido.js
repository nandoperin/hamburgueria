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

function normalizar(texto) {
  return String(texto || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

function ehCortesia(texto) {
  const n = normalizar(texto);
  return !n || CORTESIA.test(n);
}

function ehPagarSeparado(texto) {
  return PAGAR_SEPARADO.test(normalizar(texto));
}

function curto(texto) {
  return String(texto || '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXTO);
}

/** Equipe no WhatsApp + papel na cozinha, ambos com o número do pedido. */
async function encaminhar({ pedidoId, phone, cliente, texto }) {
  const quem = cliente ? `${cliente} (+${phone})` : `+${phone}`;
  const aviso = require('../texto').paraAdmin(
    `📝 *OBSERVAÇÃO — PEDIDO #${pedidoId}*\n${quem}:\n"${texto}"\n\n_Também saiu impressa na cozinha._`
  );
  const envios = await Promise.all(notify.admins().map((a) => notify.send(a, aviso).catch(() => false)));
  let impresso = false;
  try {
    const printer = require('./printer');
    impresso = Boolean(require('./printqueue').enfileirar({
      gerar: () => printer.buildObservacao({ pedidoId, cliente, texto }),
      descricao: `observação do #${pedidoId}`,
    }));
  } catch (err) {
    log.error({ evt: 'observacao', pedido: pedidoId, err }, 'falha ao imprimir a observação');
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

  const textoCurto = curto(texto);
  const foi = await encaminhar({ pedidoId: sess.orderId, phone: sess.phone, cliente: sess.name, texto: textoCurto });
  sess.observacoes = [...recentes, { n, em: Date.now() }].slice(-10);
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

module.exports = { tratarPedidoFechado, anotarParaOPedido, aoCriarPedido, ehCortesia, ehPagarSeparado, normalizar };
