/**
 * "Tem foto do X Tudão?" no WhatsApp (dono, 26/12/2026): manda a foto que a
 * loja enviou pelo painel. **Só quando o cliente pede foto** — nunca sozinho.
 *
 * Mensagem que mistura foto com pedido ("2 x tudo, tem foto?") não é tratada
 * aqui: segue o caminho de sempre, para o pedido não se perder. O carrinho e a
 * etapa da conversa nunca mudam.
 */
const tools = require('../ai/tools');
const cardapio = require('./cardapio');
const fotos = require('./fotos');
const log = require('../log');

const FOTOS_MAX = 3;
const ESPERA_MS = 10 * 60 * 1000;
// Pedido de foto é frase curta; texto longo nem chega às expressões abaixo.
const TEXTO_MAX = 200;

const norm = (s) => tools.normalizarComparacao(String(s || '')).replace(/[^a-z0-9]+/g, ' ').trim();

const FOTO = /\b(?:fotos?|fotinhas?|imagem|imagens|photos?|pictures?|pics?|imagen|imagenes)\b/;
// Comprovante, reclamação e "vou mandar a foto" são outra conversa.
const OUTRA_COISA = /\b(?:comprovantes?|recibo|zelle|pagamento|paguei|receipt|payment|cardapio|menu|catalogo|perfil|enviei|mandei|segue|recebeu|receberam|recebi|viu|viram|errad[oa]s?|veio|vieram|chegou|faltou|faltando|fri[oa]|casa|porta|predio|nao)\b/;
const CLIENTE_MANDA = /\b(?:vou|posso|ja|to|tou|estou|deixa eu|quer que eu|let me|i ll|i will|can i)\s+(?:te\s+|lhe\s+|ja\s+)?(?:mandar|enviar|mando|envio|mandando|enviando|tirar|send)\b/;
// Sinal de pedido junto da foto.
const TEM_PEDIDO = /\b(?:\d+|sem|entrega|entregar|entregam|retirada|retirar|buscar|delivery|pickup|cancela\w*|tira|troca\w*|adiciona\w*|acrescenta\w*|coloca\w*|vou querer|me ve|me da|anota|i want|i d like|quiero pedir)\b/;
const QUER_ALGO = /\b(?:quero|queria|gostaria|manda|mandar|mande|envia|enviar|envie)\b/;
const VERBO_DA_FOTO = /\b(?:(?:eu|de|pode|podia|poderia|podem|voce|voces|vc|vcs|por favor)\s+){0,4}(?:me\s+)?(?:(?:ver|mandar?|mandam|mande|enviar?|enviam|envie|mostrar?|mostre|passar?|quero|queria|gostaria|gostaria de)\s+){1,4}(?:me\s+|de\s+)?(?:(?:a|as|o|uma|umas|alguma|algumas)\s+)?(?=fotos?\b|fotinhas?\b|imagem\b|imagens\b)/g;
const PEDE = /\b(?:tem|teria|teriam|tens|tiene|tienen|have|got|manda|mandar|mandam|mande|envia|enviar|enviam|envie|mostra|mostrar|mostre|ver|send|show|see|quero|queria|gostaria|pode|podem|poderia|can|could|muestra|muestrame|mandame|enviame|passa|cade)\b/;

function ehPedidoDeFoto(texto) {
  if (String(texto || '').length > TEXTO_MAX) return false;
  const n = norm(texto);
  if (!FOTO.test(n) || OUTRA_COISA.test(n) || CLIENTE_MANDA.test(n) || TEM_PEDIDO.test(n)) return false;
  if (QUER_ALGO.test(n.replace(VERBO_DA_FOTO, ' '))) return false;
  return PEDE.test(n) || String(texto).includes('?') || /^(?:a |as |uma |umas )?(?:fotos?|imagem|imagens|photos?|pictures?)\b/.test(n);
}

/** Os produtos que podem ter foto: sem promoção (é o mesmo prato) e sem adicionais. */
const produtos = () => cardapio.allItems().filter((i) => !i.baseItemId && i.available !== false && i.category?.id !== 'adicionais');
const compactos = (item) => tools.nomesDoItem(item).filter(Boolean).map((s) => norm(s).replace(/ /g, '')).filter((s) => s.length >= 3);

/** Nome inteiro na fala ("xtudão" = "x tudao"); ganha o mais longo. */
function peloNome(fala) {
  const p = fala.split(' ').filter(Boolean);
  const janelas = new Set();
  for (let i = 0; i < p.length; i++) for (let n = 1; n <= 5 && i + n <= p.length; n++) janelas.add(p.slice(i, i + n).join(''));
  let melhor = 0;
  let achados = [];
  for (const item of produtos()) {
    const len = Math.max(0, ...compactos(item).filter((s) => janelas.has(s)).map((s) => s.length));
    if (len > melhor) { melhor = len; achados = [item]; } else if (len && len === melhor) achados.push(item);
  }
  return achados;
}

/** "foto do tudao", "foto do macarrao": todas as palavras do cardápio que ele disse. */
function pelaPalavra(fala) {
  const lista = produtos().map((item) => ({ item, palavras: new Set(norm(tools.nomesDoItem(item).filter(Boolean).join(' ')).split(' ')) }));
  const ditas = fala.split(' ').filter((p) => p.length >= 3 && lista.some((i) => i.palavras.has(p)));
  return ditas.length ? lista.filter((i) => ditas.every((p) => i.palavras.has(p))).map((i) => i.item) : [];
}

function produtosCitados(texto) {
  const partes = [texto, ...String(texto).split(/,|\n|\+|\s(?:e|ou|and|or|y)\s/i)].map(norm).filter(Boolean);
  const achados = new Map(partes.flatMap(peloNome).map((i) => [i.id, i]));
  if (achados.size) return [...achados.values()];
  const palavra = pelaPalavra(norm(texto));
  return palavra.length <= FOTOS_MAX ? palavra : [];
}

const TEXTOS = {
  qual: { pt: 'De qual produto você quer ver a foto?', en: 'Which item would you like to see a photo of?', es: '¿De qué producto quieres ver la foto?' },
  sem_foto: { pt: 'Ainda não tenho foto de', en: "I don't have a photo yet of", es: 'Todavía no tengo foto de' },
  em_falta: { pt: '_Em falta no momento._', en: '_Currently unavailable._', es: '_No disponible por ahora._' },
};
const frase = (chave, lang) => TEXTOS[chave][lang] || TEXTOS[chave].pt;

function legenda(item, lang) {
  const { preco, precoNormal } = require('./pedidoweb').precoDeHoje(item);
  const valor = `${precoNormal ? `~$${precoNormal.toFixed(2)}~ ` : ''}$${Number(preco).toFixed(2)}`;
  return [`*${cardapio.nome(item, lang)}* — ${valor}`, cardapio.descricao(item, lang),
    cardapio.disponivel(item) ? '' : frase('em_falta', lang)].filter(Boolean).join('\n');
}

/** Devolve true quando respondeu. Falha aqui nunca derruba o atendimento. */
async function tratar(sess, texto, send) {
  const esperando = sess.fotoPerguntada && Date.now() - sess.fotoPerguntada < ESPERA_MS;
  delete sess.fotoPerguntada;
  try {
    let escolhidos = null;
    if (ehPedidoDeFoto(texto)) escolhidos = produtosCitados(texto);
    else if (esperando) {
      // Depois de "De qual produto?": só o nome do produto, nada além.
      const so = norm(texto).replace(/^(?:(?:do|da|de|o|a|os|as|the|del|la|el)\s+)+/, '').replace(/ /g, '');
      escolhidos = produtos().filter((i) => compactos(i).includes(so));
      if (!escolhidos.length) return false;
    } else return false;

    const lang = sess.lang || 'pt';
    if (!escolhidos.length) {
      sess.fotoPerguntada = Date.now();
      await send(frase('qual', lang));
      log.info({ evt: 'foto_cliente', motivo: 'qual' }, 'cliente pediu foto sem dizer o produto');
      return true;
    }
    let enviadas = 0;
    const faltou = [];
    for (const item of escolhidos.slice(0, FOTOS_MAX)) {
      const texto1 = legenda(item, lang);
      if (await fotos.enviar(sess.phone, item, texto1)) enviadas += 1;
      else faltou.push(`${frase('sem_foto', lang)} *${cardapio.nome(item, lang)}*.\n\n${texto1}`);
    }
    if (faltou.length) {
      const site = require('./site-link').frase('cardapio', lang);
      await send([...faltou, site].filter(Boolean).join('\n\n'));
    }
    log.info({ evt: 'foto_cliente', itens: escolhidos.map((i) => i.id), enviadas }, 'cliente pediu foto do produto');
    return true;
  } catch (err) {
    log.warn({ evt: 'foto_cliente', err: err.message }, 'pedido de foto não respondido — segue o fluxo de sempre');
    return false;
  }
}

module.exports = { tratar, ehPedidoDeFoto, produtosCitados };
