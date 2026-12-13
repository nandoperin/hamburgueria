const { t, prazoPedido } = require('../../i18n');
const log = require('../../log');
const entrada = require('../../entrada');
const delivery = require('../../services/delivery');
const zelle = require('../../services/zelle');
const db = require('../../db/queries');
const notify = require('../notify');
const salsicha = require('../../services/preparo-salsicha');
const cardapio = require('../../services/cardapio');
const modifiers = require('../../services/modifiers');

async function exigirPreparo(session, send) {
  const pergunta = salsicha.pergunta(session);
  if (!pergunta) return false;
  session.state = 'ORDER';
  await send(pergunta);
  return true;
}

/**
 * Cidade desligada no painel depois que o cliente a escolheu (auditoria do
 * food truck, 10/2026): a entrega não segue para lá. O pedido volta à
 * pergunta da cidade, com o carrinho intacto.
 */
async function exigirCidadeAtual(session, send) {
  if (session.orderType !== 'delivery' || !session.city?.id) return false;
  if (delivery.getCityById(session.city.id)) return false;
  const lang = session.lang || 'pt';
  const cidade = session.city.label;
  session.city = null;
  session.state = 'ORDER';
  session.editingCart = false;
  await send(t(lang, 'cidade_indisponivel_agora', { cidade, cidades: delivery.nomesDasCidades().join(', ') }));
  return true;
}

/**
 * Teto de quantidade (até 10 do mesmo item, 30 no pedido) — dono, 23/10.
 * Chamada junto de `exigirPreparo`, nos mesmos três pontos: o pedido volta à
 * edição com o aviso, e o carrinho fica como está para o cliente ajustar.
 */
async function exigirLimite(session, send) {
  const limites = require('../../services/limites');
  const passou = limites.excede(session.cart);
  if (!passou) return false;
  session.state = 'ORDER';
  session.editingCart = true;
  const lang = session.lang || 'pt';
  await send(t(lang, passou.tipo === 'item' ? 'limite_por_item' : 'limite_por_pedido', {
    max_item: limites.POR_ITEM,
    max_pedido: limites.POR_PEDIDO,
    item: passou.linha ? (passou.linha.nomeCozinha || passou.linha.name) : '',
    quantidade: passou.quantidade,
  }));
  return true;
}

const CONFIRM_YES = {
  pt: ['sim', 's'],
  en: ['yes', 'y'],
  es: ['sí', 'si', 's'],
};
const CONFIRM_NO = {
  pt: ['não', 'nao', 'n'],
  en: ['no', 'n'],
  es: ['no', 'n'],
};
// Ids literais que CONFIRM_YES/CONFIRM_NO já reconhecem — o botão é só outro
// jeito de mandar a mesma palavra, sem exigir nenhuma mudança no matches().
// "Sim" e "Não" sozinhos não diziam o que cada um faz — e o "Não" parecia
// desistir do pedido, quando na verdade devolve ao cardápio com o carrinho
// intacto. O rótulo agora conta o resultado. Limite de 20 caracteres.
const CONFIRM_BUTTONS = {
  pt: [
    { id: 'sim', title: '✅ Sim, finalizar' },
    { id: 'não', title: '✏️ Não, alterar' },
  ],
  en: [
    { id: 'yes', title: '✅ Yes, checkout' },
    { id: 'no', title: '✏️ No, edit order' },
  ],
  es: [
    { id: 'sí', title: '✅ Sí, finalizar' },
    { id: 'no', title: '✏️ No, modificar' },
  ],
};
const CHECKOUT_WORDS = {
  pt: ['finalizar', 'checkout', 'pagar'],
  en: ['checkout', 'done', 'pay', 'finish'],
  es: ['pagar', 'finalizar', 'listo'],
};
function formatPrice(p) {
  return `$${p.toFixed(2)}`;
}

function cartLines(cart) {
  return cart
    .map((i) => `• ${i.name} x${i.qty} — ${formatPrice(i.price * i.qty)}`)
    .join('\n');
}

const TITULOS_RESUMO = {
  pt: { produtos: 'Lanches e produtos', adicionais: 'Adicionais', cada: 'cada', parte: 'à parte', junto: 'junto', no: 'no' },
  en: { produtos: 'Food and drinks', adicionais: 'Add-ons', cada: 'each', parte: 'on the side', junto: 'inside', no: 'on' },
  es: { produtos: 'Comida y bebidas', adicionais: 'Adicionales', cada: 'cada', parte: 'aparte', junto: 'junto', no: 'en' },
};
const PONTOS_BIFE = {
  mal_passado: { pt: 'bife mal passado', en: 'rare beef patty', es: 'carne poco hecha' },
  ao_ponto: { pt: 'bife ao ponto', en: 'medium beef patty', es: 'carne al punto' },
  bem_passado: { pt: 'bife bem passado', en: 'well-done beef patty', es: 'carne bien hecha' },
};

function comPontoBife(nome, line, lang) {
  const ponto = PONTOS_BIFE[line.pontoBife];
  const pontoBacon = modifiers.nomePontoBacon(line.pontoBacon, lang);
  const aParte = modifiers.nomeMaioneseAParte(line.maioneseAParte, lang);
  const extras = [ponto ? (ponto[lang] || ponto.pt) : null, pontoBacon, aParte].filter(Boolean);
  return extras.length ? `${nome} (${extras.join(', ')})` : nome;
}

function produtoDaLinha(line) {
  return line.productId || String(line.id || '').split(':')[0];
}

function detalhePreparo(line, textos) {
  if (line.preparoSalsicha?.modo === 'a_parte') return ` (${textos.parte})`;
  if (line.preparoSalsicha?.modo === 'junto') return ` (${textos.junto})`;
  return '';
}

/** No resumo, separa o preço-base do valor de cada adicional. */
function summaryLines(cart, lang = 'pt') {
  const textos = TITULOS_RESUMO[lang] || TITULOS_RESUMO.pt;
  const produtos = [];
  const adicionais = [];

  for (const line of cart) {
    const item = cardapio.itemById(produtoDaLinha(line));
    const categoria = item?.category?.id;
    if (categoria === 'adicionais') {
      adicionais.push(
        `• ${item.name?.[lang] || item.name?.pt || line.name}${detalhePreparo(line, textos)} ` +
        `x${line.qty} — ${formatPrice(line.price * line.qty)}`
      );
      continue;
    }

    const idsAdicionados = Array.isArray(line.added) ? line.added : [];
    if (!item || !idsAdicionados.length) {
      produtos.push(`• ${line.name} x${line.qty} — ${formatPrice(line.price * line.qty)}`);
      continue;
    }

    const semAdicionais = modifiers.validar(item, {
      remover: (Array.isArray(line.removed) ? line.removed : [])
        .filter((id) => !(line.maioneseAParte && id === 'maionese')),
      acrescentar: [],
    });
    if (!semAdicionais.ok) {
      produtos.push(`• ${line.name} x${line.qty} — ${formatPrice(line.price * line.qty)}`);
      continue;
    }
    const totalAdicionaisUnit = idsAdicionados.reduce((soma, id) => soma + modifiers.precoDe(id), 0);
    const precoBase = line.price - totalAdicionaisUnit;
    produtos.push(
      `• ${comPontoBife(modifiers.rotulo(item, semAdicionais, lang), line, lang)} x${line.qty} — ` +
      formatPrice(precoBase * line.qty)
    );
    // O lanche vai junto: "Cebola x1" solto parecia avulso (dono, 18/09, #162).
    const noLanche = `${textos.no} ${item.name?.[lang] || item.name?.pt || line.name}`;
    for (const id of idsAdicionados) {
      const preparo = id === 'salsicha' ? detalhePreparo(line, textos) : '';
      const preco = modifiers.precoDe(id);
      adicionais.push(
        `• ${modifiers.nomeDe(id, lang)}${preparo} ${noLanche} x${line.qty} — ` +
        `${formatPrice(preco * line.qty)}${line.qty > 1 ? ` (${formatPrice(preco)} ${textos.cada})` : ''}`
      );
    }
  }

  if (!adicionais.length) return produtos.join('\n');
  return `*${textos.produtos}*\n${produtos.join('\n')}\n\n` +
    `*${textos.adicionais}*\n${adicionais.join('\n')}`;
}

function subtotalOf(cart) {
  return require('../session').subtotalDoCarrinho(cart);
}

function matches(dict, lang, input) {
  return dict[lang]?.includes(input) || dict.en.includes(input);
}

/**
 * A resposta ao "Confirmar? Sim (s) ou Não (n)": 'sim', 'nao' ou null.
 *
 * Só "sim"/"s" exatos fechavam o pedido; "sim\nobrigado" ia para a IA, que
 * nem sempre marcava a confirmação, e o pedido não fechava (dono, 25/09).
 * Agora vale a afirmação ou a negação curta, com cortesia junto ("sim,
 * obrigado", "ok 👍", "pode fechar", "n obrigada"). Qualquer outra coisa
 * ("não, tira a cebola", uma pergunta) continua indo para a IA — null.
 */
const AFIRMA = [
  'sim', 's', 'ss', 'si', 'sm', 'simm', 'sim sim', 'isso', 'isso mesmo', 'isso ai', 'exato', 'certo',
  'correto', 'ta certo', 'esta certo', 'tudo certo', 'ok', 'okay', 'okk', 'blz', 'beleza', 'claro',
  'perfeito', 'fechado', 'confirmo', 'confirma', 'confirmado', 'confirmar', 'pode', 'pode sim',
  'pode ser', 'pode confirmar', 'pode fechar', 'pode mandar', 'manda', 'fecha', 'bora', 'yes', 'y',
];
const NEGA = ['nao', 'n', 'nn', 'no', 'nope', 'nao obrigado', 'nao obrigada'];
const CORTESIA = /\b(?:obrigad[oa]s?|obg|brigad[oa]|valeu|vlw|por favor|pfv|pf|grato|grata|thanks|thank you|gracias|amigo|amiga|moco|moca)\b/g;

function respostaDoResumo(text) {
  const limpo = String(text || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(CORTESIA, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  if (AFIRMA.includes(limpo)) return 'sim';
  if (NEGA.includes(limpo)) return 'nao';
  return null;
}

/**
 * A resposta curta ao "Cash (c) ou Zelle (z)?": 'cash', 'zelle' ou null.
 *
 * Mesma ideia do resumo (dono, 25/09): a letra, o nome ou "dinheiro", com
 * cortesia ou "vou pagar em" junto. Pergunta ("aceita cartão?") e qualquer
 * frase maior continuam indo para a IA — null.
 */
const ESCOLHA_PAGAMENTO = {
  c: 'cash', cash: 'cash', cahs: 'cash', cas: 'cash', dinheiro: 'cash', dinheito: 'cash',
  especie: 'cash', 'em especie': 'cash', 'na entrega': 'cash', 'na retirada': 'cash', 'na hora': 'cash',
  z: 'zelle', zelle: 'zelle', zele: 'zelle', zell: 'zelle', zeele: 'zelle', transferencia: 'zelle',
};
const ENCHIMENTO_PAGAMENTO = /\b(?:vou|vai|quero|prefiro|pode|ser|pagar|pago|pagamento|com|em|no|na|pelo|pela|via|por|de|o|a)\b/g;

function escolhaDePagamento(text) {
  const original = String(text || '');
  if (/\?/.test(original)) return null;
  const n = original
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(CORTESIA, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  if (ESCOLHA_PAGAMENTO[n]) return ESCOLHA_PAGAMENTO[n];
  if (/^(?:(?:vou|quero) )?(?:pagar|pago|pagamento) na (?:entrega|retirada|hora)$/.test(n)) return 'cash';
  const semEnchimento = n.replace(ENCHIMENTO_PAGAMENTO, ' ').replace(/\s+/g, ' ').trim();
  // Uma letra solta só vale sozinha: "a c" não é escolha.
  if (semEnchimento.length === 1 && semEnchimento !== n) return null;
  return ESCOLHA_PAGAMENTO[semEnchimento] || null;
}

function confirmacaoExata(lang, text) {
  const input = String(text || '').trim().toLowerCase();
  return matches(CONFIRM_YES, lang, input) || matches(CONFIRM_NO, lang, input) ||
    respostaDoResumo(text) !== null;
}

async function showCart(session, send) {
  const lang = session.lang;
  if (!session.cart.length) {
    await send(t(lang, 'cart_empty'));
    return;
  }
  await send(
    t(lang, 'cart_summary', {
      items: cartLines(session.cart),
      subtotal: subtotalOf(session.cart).toFixed(2),
    })
  );
}

function renderSummary(session) {
  if (session.orderType === 'pickup') {
    return t(session.lang, 'order_summary_pickup', {
      items: summaryLines(session.cart, session.lang),
      total: session.total.toFixed(2),
      pickup_address: delivery.enderecoRetirada() || t(session.lang, 'pickup_address_unset'),
      estimated_time: prazoPedido(session.lang, 'pickup'),
    });
  }

  return t(session.lang, 'order_summary', {
    items: summaryLines(session.cart, session.lang),
    subtotal: session.subtotal.toFixed(2),
    delivery_fee: session.deliveryFee.toFixed(2),
    total: session.total.toFixed(2),
    city: session.city.label,
    address: session.address,
    estimated_time: prazoPedido(session.lang, 'delivery'),
  });
}

/** Calcula os totais e leva o pedido ao resumo de confirmação. */
function prepareConfirmation(session) {
  require('../../services/promotions').reprecificarCarrinho(
    session.cart,
    session.lang || 'pt'
  );
  const subtotal = subtotalOf(session.cart);
  // A cidade como está no painel AGORA: a taxa mudada no meio do pedido vale
  // no resumo (auditoria do food truck, 10/2026). A sessão guardava a cópia
  // do momento em que o cliente escolheu.
  const cidadeAtual = session.city?.id ? delivery.getCityById(session.city.id) : null;
  if (cidadeAtual) session.city = cidadeAtual;
  const fee =
    session.orderType === 'pickup'
      ? 0
      : delivery.getDeliveryFee(session.city, subtotal);

  session.subtotal = subtotal;
  session.deliveryFee = fee;
  session.total = subtotal + fee;
  session.state = 'CONFIRM';
}

/**
 * Teto do corpo de uma mensagem interativa na Cloud API.
 *
 * Estourar faz a Meta recusar a mensagem inteira — o cliente ficaria sem o
 * resumo. Por isso o aviso que vem fundido só entra se couber; se não couber,
 * ele sai numa mensagem própria, que é o comportamento antigo.
 */
const CORPO_MAX = 1024;

// Mensagem de texto simples aguenta bem mais que o corpo interativo — o
// carrinho fundido na pergunta do nome cabe com folga.
const TEXTO_MAX = 4096;

/**
 * Junta o aviso ao corpo da próxima mensagem, em vez de gastar uma mensagem só
 * para ele. Ver `docs/FLOW.md` — é a regra que rege todo o enxugamento: o
 * reconhecimento se funde na pergunta seguinte, nunca é apagado.
 */
function fundir(aviso, corpo, limite = CORPO_MAX) {
  if (!aviso) return { corpo, sobrou: null };
  const junto = `${aviso}\n\n${corpo}`;
  return junto.length <= limite
    ? { corpo: junto, sobrou: null }
    : { corpo, sobrou: aviso };
}

/**
 * Texto simples com o aviso fundido.
 *
 * Se não couber, o aviso sai numa mensagem própria — nunca é descartado. Foi
 * quase o erro aqui: usar só o corpo devolvido por `fundir` faria o carrinho
 * sumir em silêncio num pedido grande.
 */
async function enviarComAviso(send, aviso, corpo) {
  const { corpo: junto, sobrou } = fundir(aviso, corpo, TEXTO_MAX);
  if (sobrou) await send(sobrou);
  await send(junto);
}

/** Manda o resumo com botões Sim/Não; sem suporte a rich, cai no texto de sempre. */
async function sendConfirmPrompt(session, send, aviso = null) {
  const buttons = CONFIRM_BUTTONS[session.lang] || CONFIRM_BUTTONS.en;
  const { corpo, sobrou } = fundir(aviso, renderSummary(session));

  if (sobrou) await send(sobrou);

  const sentButtons = await notify.sendButtons(session.phone, {
    body: corpo,
    buttons,
  });
  if (!sentButtons) await send(corpo);
}

// ---------------------------------------------------------------- checkout

function isCheckoutWord(lang, input) {
  return matches(CHECKOUT_WORDS, lang, input.trim().toLowerCase());
}

/**
 * Fecha o pedido, coletando pelo caminho o que ainda faltar.
 *
 * É aqui que o cadastro e o endereço são pedidos, e não antes do cardápio.
 * O motivo é de funil: tudo que exige **digitação** fica depois do carrinho,
 * quando o cliente já escolheu o que quer e tem motivo para terminar. Antes do
 * cardápio sobram só toques — idioma, entrega/retirada e cidade —, que custam
 * pouco e respondem cedo a pergunta que mataria a experiência se viesse tarde:
 * "vocês entregam aqui?".
 *
 * Cada etapa que falta interrompe e volta para cá quando respondida, então a
 * ordem vale igual para o fluxo de texto e para o carrinho do catálogo.
 */
/**
 * O que ainda falta para fechar — `null` quando o próximo passo é confirmar.
 *
 * Existe para que outros saibam, **antes** de chamar o checkout, se ele vai
 * interromper com uma pergunta ou ir direto ao resumo. O carrinho vindo do
 * catálogo usa isso para não exibir a lista de itens logo antes do resumo, que
 * já traz a mesma lista.
 *
 * É a mesma sequência que `startCheckout` executa, num lugar só — as duas
 * saindo de sincronia seria um jeito silencioso de o carrinho reaparecer.
 */
function oQueFalta(session) {
  if (!session.orderType) return 'orderType';
  if (session.orderType === 'delivery' && !session.address) return 'address';
  if (!session.name) return 'name';
  if (!session.paymentMethod) return 'paymentMethod';
  return null;
}

async function startCheckout(session, send, aviso = null) {
  if (await exigirPreparo(session, send)) return;
  if (await exigirLimite(session, send)) return;
  if (await exigirCidadeAtual(session, send)) return;
  const lang = session.lang;

  if (!session.cart.length) {
    await send(t(lang, 'cart_empty'));
    return;
  }

  const subtotal = subtotalOf(session.cart);
  const min = delivery.getMinOrder();
  if (subtotal < min) {
    await send(
      t(lang, 'below_minimum', {
        min: min.toFixed(2),
        current: subtotal.toFixed(2),
      })
    );
    return;
  }

  // Só falta quando o carrinho chegou pelo catálogo antes de qualquer pergunta.
  if (!session.orderType) {
    const mais = require('../../services/mais-itens').pergunta(session);
    if (mais) {
      session.state = 'ORDER';
      await enviarComAviso(send, aviso, mais);
      require('../../ai/agente').registrarSaudacao(session, mais);
      return;
    }
    await require('./ordertype').ask(session, send, aviso);
    return;
  }

  if (session.orderType === 'delivery' && !session.address) {
    session.state = 'ADDRESS';
    await enviarComAviso(send, aviso, t(lang, 'ask_address'));
    return;
  }

  // Endereço herdado do pedido anterior: avisa uma vez, aqui, onde ainda dá
  // para trocar antes de confirmar. Vai junto do que vier a seguir em vez de
  // sozinho — o endereço já aparece no resumo, e o que a mensagem realmente
  // acrescenta é ensinar o "trocar endereço", que cabe no mesmo balão.
  let acumulado = aviso;
  if (
    session.orderType === 'delivery' &&
    session.address === session.lastAddress &&
    !session.avisouEndereco
  ) {
    session.avisouEndereco = true;
    const reuso = t(lang, 'address_reused', { address: session.address });
    acumulado = acumulado ? `${acumulado}\n\n${reuso}` : reuso;
  }

  if (!session.name) {
    session.state = 'PROFILE';
    await enviarComAviso(send, acumulado, t(lang, 'ask_profile'));
    return;
  }

  // A forma de pagamento é a última pergunta antes do resumo, e por isso
  // mesmo é feita uma vez só: quem responde "cash" aqui não é perguntado de
  // novo mais adiante (era o que fazia o cliente trocar de ideia à toa).
  if (!session.paymentMethod) {
    session.state = 'PAYMENT_METHOD';
    await enviarComAviso(send, acumulado, t(lang, 'payment_method_ask'));
    return;
  }

  prepareConfirmation(session);
  await sendConfirmPrompt(session, send, acumulado);
}

/**
 * Retoma o fluxo depois de definir tipo de entrega e endereço.
 *
 * No fluxo de texto o carrinho ainda está vazio aqui, então seguimos para o
 * cardápio. Vindo do catálogo ele já chegou montado — nesse caso mandar o
 * cardápio de novo faria o cliente refazer o pedido, então vamos direto pagar.
 */
async function resumeAfterDelivery(session, send, aviso = null) {
  if (session.cart.length) {
    await startCheckout(session, send, aviso);
    return;
  }

  await require('./menu').presentMenu(session, send, aviso);
}

// ------------------------------------------------------------- estado ORDER

async function handle(session, text, send) {
  const lang = session.lang;
  const input = text.trim().toLowerCase();

  const addMatch = input.match(/^\+(\d+)$/);
  const removeMatch = input.match(/^-(\d+)$/);

  if (addMatch) {
    const idx = parseInt(addMatch[1], 10) - 1;
    if (session.cart[idx]) session.cart[idx].qty += 1;
    await showCart(session, send);
    return;
  }

  if (removeMatch) {
    const idx = parseInt(removeMatch[1], 10) - 1;
    if (session.cart[idx]) {
      session.cart[idx].qty -= 1;
      if (session.cart[idx].qty <= 0) session.cart.splice(idx, 1);
    }
    await showCart(session, send);
    return;
  }

  if (['carrinho', 'cart', 'carrito'].includes(input)) {
    await showCart(session, send);
    return;
  }

  if (isCheckoutWord(lang, input)) {
    await startCheckout(session, send);
    return;
  }

  const menu = require('./menu');

  // Número dentro de uma categoria = adicionar outro item dela.
  if (/^\d+$/.test(input) && input !== '0' && session.currentCategory != null) {
    await menu.handle(session, input, send);
    return;
  }

  await menu.sendMainMenu(session, send);
}

// ----------------------------------------------------------- estado ADDRESS

/**
 * O endereço é pedido no checkout, com o carrinho pronto — então daqui se
 * volta para lá, que segue cobrando o que ainda faltar.
 *
 * `resumeAfterDelivery` cobre o caso raro de o endereço ter sido informado com
 * o carrinho vazio (cliente que digita "trocar endereço" antes de escolher):
 * aí ele leva ao cardápio em vez de tentar fechar um pedido sem itens.
 */
async function handleAddress(session, text, send) {
  const lang = session.lang;
  // O mínimo já existia; o teto faltava. O endereço é a linha que o entregador
  // lê no papel, e ela sai em caixa alta e fonte ampliada — sem limite, um
  // endereço longo empurra o total da comanda para a segunda página.
  const address = entrada.curto(text, entrada.LIMITES.endereco);

  if (address.length < 5) {
    await send(t(lang, 'address_too_short'));
    return;
  }

  session.address = address;
  await resumeAfterDelivery(session, send);
}

// ----------------------------------------------------------- estado CONFIRM

async function handleConfirm(session, text, send) {
  const lang = session.lang;
  const input = text.trim().toLowerCase();
  const resposta = respostaDoResumo(text);

  // "Não" não é desistir: é querer mexer no pedido. Devolve o cardápio com o
  // carrinho intacto, e oferece o 0 para quem realmente quer começar de novo.
  if (matches(CONFIRM_NO, lang, input) || resposta === 'nao') {
    session.currentCategory = null;

    /**
     * Com a IA ligada: UMA mensagem, e ela conduz o resto.
     *
     * Antes saíam duas — o "sem problema" e, logo atrás, o cardápio inteiro em
     * lista de categorias. Relatado assim: *"primeira mensagem ok, segunda
     * mensagem vem lista de chatbot"*. O cliente que recusou o resumo quase
     * sempre quer mudar **uma coisa**, e para isso basta ele dizer o quê —
     * despejar o cardápio é responder uma pergunta que ele não fez.
     *
     * A mensagem única já carrega as duas saídas (`cardápio` e `0`), então
     * quem realmente quer navegar continua tendo por onde. É o mesmo
     * enxugamento da saudação: o menu numerado é o fallback do fluxo sem IA,
     * não o comportamento padrão de um bot que conversa.
     */
    if (require('../../ai/provider').habilitada()) {
      session.state = 'ORDER';
      session.editingCart = true;
      const mensagem = t(lang, 'order_declined_ia');
      await send(mensagem);
      require('../../ai/agente').registrarEdicaoCarrinho(session, mensagem);
      return;
    }

    await send(t(lang, 'order_declined'));
    // presentMenu, não sendMainMenu: quem tem catálogo configurado deve receber
    // o cartão de novo, e não a lista de categorias em texto.
    await require('./menu').presentMenu(session, send);
    return;
  }

  if (!matches(CONFIRM_YES, lang, input) && resposta !== 'sim') {
    await sendConfirmPrompt(session, send);
    return;
  }

  // Compatibilidade com uma sessão antiga aberta durante o deploy.
  if (!session.paymentMethod) {
    session.state = 'PAYMENT_METHOD';
    await send(t(lang, 'payment_method_ask'));
    return;
  }

  await createOrderAndPay(session, send, session.paymentMethod, session.changeFor);
}

// ------------------------------------------- criação do pedido + pagamento

function normalizar(text) {
  return String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9.,]+/g, ' ').trim();
}

function metodoDoTexto(text) {
  const n = normalizar(text);
  if (/\b(?:zelle|zele|transferencia)\b/.test(n)) return 'zelle';
  if (/\b(?:cash|dinheiro|pagar na hora|pago na entrega|pagar na entrega|pago na retirada|pagar na retirada|efetivo)\b/.test(n)) return 'cash';
  return null;
}

async function handlePayment(session, text, send, recognized = {}) {
  if (session.state === 'PAYMENT_METHOD') {
    const method = recognized.method || metodoDoTexto(text);
    if (!method) {
      await send(t(session.lang, 'payment_method_ask'));
      return;
    }
    if (method === 'zelle') {
      session.paymentMethod = 'zelle';
      session.changeFor = null;
      return startCheckout(session, send);
    }

    session.paymentMethod = 'cash';
    session.changeFor = null;
    return startCheckout(session, send);
  }

  // Compatibilidade com alguma sessão aberta durante a troca de versão:
  // a etapa de troco deixou de existir e segue sem pedir outra resposta.
  if (session.state === 'CASH_CHANGE') {
    session.paymentMethod = 'cash';
    session.changeFor = null;
    return startCheckout(session, send);
  }
}

async function createOrderAndPay(session, send, method = 'zelle', changeFor = null) {
  if (await exigirPreparo(session, send)) return;
  if (await exigirLimite(session, send)) return;
  if (await exigirCidadeAtual(session, send)) return;
  const lang = session.lang;

  // A taxa mudou no painel depois do resumo (auditoria do food truck, 10/2026):
  // o cliente confirma de novo o valor certo, em vez de pagar o antigo.
  if (session.orderType === 'delivery' && session.city?.id && session.deliveryFee != null) {
    const atual = delivery.getCityById(session.city.id);
    const taxaAgora = Number(delivery.getDeliveryFee(atual, subtotalOf(session.cart)));
    if (taxaAgora !== Number(session.deliveryFee)) {
      prepareConfirmation(session);
      await send(t(lang, 'taxa_mudou', { fee: taxaAgora.toFixed(2) }));
      await sendConfirmPrompt(session, send);
      return;
    }
  }

  if (method === 'cash' && changeFor !== null && changeFor < Number(session.total)) {
    await send(t(lang, 'cash_change_too_low', { total: Number(session.total).toFixed(2) }));
    session.state = 'CASH_CHANGE';
    return;
  }

  /**
   * Sem Zelle configurado, o pedido não fecha.
   *
   * É a mesma inversão de `ambiente.js`: o caso não previsto cai do lado
   * fechado. Deixar passar mandaria o cliente transferir dinheiro para
   * `PREENCHER: nome do destinatário` — e quem descobriria seria ele, com o
   * dinheiro já fora. Recusar custa uma venda; o outro custa a confiança e o
   * dinheiro de alguém.
   *
   * O boot já grita sobre isso (`index.js#conferirConfig`). Aqui é a última
   * barreira, no ponto em que o dano aconteceria.
   */
  const pronto = method === 'zelle' ? zelle.conferir() : { ok: true };
  if (!pronto.ok) {
    log.error(
      { evt: 'pagamento', faltando: pronto.faltando },
      'pedido recusado: config/pagamento.json incompleto'
    );
    await send(t(lang, 'payment_error'));
    return;
  }

  // Entrega sem cidade ou endereço não vira pedido (12/12, 17814993946): ele
  // trocou para entrega no resumo, disse "Sim" e o pedido quebrou. Volta a
  // pedir o que falta, sem criar nada.
  if (session.orderType === 'delivery' && (!session.city || !session.address)) {
    log.warn({ evt: 'pedido', cidade: Boolean(session.city), endereco: Boolean(session.address) },
      'confirmação de entrega sem cidade/endereço: volta a coletar');
    session.state = 'ORDER';
    const proxima = require('../../ai/tools').mensagemColeta(session);
    await send(proxima || t(lang, 'collect_address'));
    return;
  }

  try {
    const customer = await db.upsertCustomer({
      phone: session.phone,
      lang,
      name: session.name,
      email: session.email,
    });
    session.customerId = customer.id;

    const isPickup = session.orderType === 'pickup';
    const pickup = delivery.getPickup();

    const order = await db.createOrder({
      customerId: customer.id,
      phone: session.phone,
      lang,
      orderType: session.orderType,
      customerName: session.name,
      items: session.cart,
      city: isPickup ? pickup.label : session.city.label,
      address: isPickup ? delivery.enderecoRetirada() || pickup.label : session.address,
      subtotal: session.subtotal,
      deliveryFee: session.deliveryFee,
      total: session.total,
    });
    session.orderId = order.id;
    // "Cobrar separado" dito durante a montagem: agora com o número do pedido,
    // para a equipe e para a cozinha (13/12). Falhar aqui não derruba o pedido.
    require('../../services/observacao-pedido').aoCriarPedido(session, order)
      .catch((err) => log.error({ evt: 'observacao', err }, 'falha ao encaminhar observação do pedido'));

    // A partir daqui toda linha desta conversa leva o número do pedido — é o
    // que liga o relato do cliente ("o #31 não chegou") ao que aconteceu antes.
    log.marcar({ pedido: order.id });
    log.info(
      {
        evt: 'pedido',
        tipo: session.orderType,
        itens: session.cart.length,
        total: session.total,
        cidade: isPickup ? null : session.city?.label,
      },
      `pedido #${order.id} criado`
    );

    // Cash e Zelle liberam a cozinha do mesmo jeito: o pedido vira `paid`, que
    // é a fila de preparo, e o pagamento continua a conferir. O Zelle de
    // entrega esperava o print até 13/09 — e era o print que atrasava a venda.
    if (method === 'cash') {
      await db.createCashPayment({ orderId: order.id, amount: session.total, changeFor });
    } else {
      await db.createZellePayment({ orderId: order.id, amount: session.total });
    }

    // Guarda o destino para o próximo pedido reaproveitar sem redigitar.
    if (!isPickup) {
      session.lastAddress = session.address;
      session.lastCityId = session.city.id;
    }

    // O carrinho existia para montar este pedido, que agora está no banco.
    // Mantê-lo fazia os itens reaparecerem no pedido seguinte.
    session.cart = [];
    session.paymentMethod = method;
    session.changeFor = changeFor;
    session.state = method === 'cash' || isPickup ? 'ORDER_COMPLETE' : 'PAYMENT_PENDING';

    log.info(
      {
        evt: 'pagamento',
        fase: method === 'cash'
          ? 'cash_a_cobrar'
          : isPickup ? 'zelle_conferir_na_retirada' : 'zelle_comprovante_pendente',
        metodo: method,
      },
      'pedido liberado para impressão, pagamento a conferir'
    );

    // O texto sai do i18n, não de um modelo: é a mensagem que carrega para
    // onde mandar dinheiro e quanto. Gerar isso por LLM seria pôr o valor e o
    // destinatário na mão de quem pode alucinar os dois.
    // No fim da confirmação, só acrescentado: o convite para o site (dono, 09/10).
    // Com entrega, antes do site: o telefone do entregador, se cadastrado (14/11).
    const comEntregador = (texto) => (isPickup ? texto : require('../../services/entregador').acrescentar(texto, lang));
    const comSite = (texto) => require('../../services/site-link').acrescentar(comEntregador(texto), 'pos_pedido', lang);
    if (method === 'cash') {
      const devolver = changeFor === null ? null : changeFor - Number(order.total);
      await send(comSite(t(lang, 'cash_confirmed', {
        order_id: order.id,
        total: Number(order.total).toFixed(2),
        estimated_time: prazoPedido(lang, order.order_type),
        change: changeFor === null ? '' : t(lang, 'cash_change_line', {
          change_for: Number(changeFor).toFixed(2),
          return_amount: devolver.toFixed(2),
        }),
      })));
    } else if (isPickup) {
      await send(comSite(t(lang, 'zelle_pickup_confirmed', {
        order_id: order.id,
        total: Number(order.total).toFixed(2),
        estimated_time: prazoPedido(lang, 'pickup'),
      })));
    } else {
      await send(comSite(zelle.instrucoes(order, lang)));
    }
  } catch (err) {
    log.error({ evt: 'erro', err }, 'falha ao criar pedido');
    await send(t(lang, 'payment_error'));
  }
}

/**
 * Calcula os totais e manda o resumo de confirmação.
 *
 * Existe para o agente de IA chegar aqui sem passar pelo checkout numerado. O
 * resumo continua sendo **texto do código**, com números que o código somou —
 * é a fronteira do desenho: a conversa é do modelo, o compromisso é nosso. O
 * cliente confirma o que o sistema escreveu, não o que o modelo lembrou.
 */
async function mostrarResumo(session, send) {
  if (await exigirPreparo(session, send)) return;
  if (await exigirLimite(session, send)) return;
  if (await exigirCidadeAtual(session, send)) return;
  session.editingCart = false;
  prepareConfirmation(session);
  if (!session.paymentMethod) {
    session.state = 'PAYMENT_METHOD';
    await send(t(session.lang, 'payment_method_ask'));
    return;
  }
  await sendConfirmPrompt(session, send);
}

module.exports = {
  handle,
  mostrarResumo,
  handleAddress,
  handleConfirm,
  handlePayment,
  metodoDoTexto,
  createOrderAndPay,
  startCheckout,
  summaryLines,
  confirmacaoExata,
  respostaDoResumo,
  escolhaDePagamento,
  resumeAfterDelivery,
  isCheckoutWord,
  showCart,
  oQueFalta,
};
