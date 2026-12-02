const { t } = require('../../i18n');
const log = require('../../log');
const delivery = require('../../services/delivery');
const db = require('../../db/queries');
const notify = require('../notify');
const { ehSoSaudacao, ehSoIntencaoDePedido } = require('../../services/saudacao');

const LANG_MAP = { 1: 'pt', 2: 'en', 3: 'es' };

/**
 * O idioma padrão. Não há tela de escolha.
 *
 * A clientela é brasileira e a pergunta de idioma custava caro: ela abria o
 * atendimento e **prendia** quem não respondesse exatamente "1", "2" ou "3" —
 * o estado só saía de LANGUAGE com um desses, e qualquer outra coisa devolvia
 * a saudação. Quem escrevia "quero um x-bacon" de cara entrava em laço.
 *
 * Quem precisar de outro idioma continua tendo saída: o comando `idioma` /
 * `language` refaz a pergunta a qualquer momento (`askLanguageAgain`), e a
 * escolha fica gravada no cadastro. O que saiu foi a barreira na entrada, não
 * o suporte a três línguas.
 */
const PRE_LANG = 'pt';
const LANG_BUTTONS = [
  { id: '1', title: '🇧🇷 Português' },
  { id: '2', title: '🇺🇸 English' },
  { id: '3', title: '🇪🇸 Español' },
];

/** Áreas de entrega com preços — mostradas já na primeira mensagem. */
function buildAreas(lang) {
  const cities = delivery.getCities();

  // Sem cidade ativa o `{cities}` sairia vazio e a frase ficaria solta
  // ("Entregamos em:" seguido de nada). Cenário próprio, texto próprio.
  if (!cities.length) return t(lang, 'welcome_areas_pickup');

  return t(lang, 'welcome_areas', {
    cities: cities.map((c) => `• ${c.label} — $${c.delivery_fee.toFixed(2)}`).join('\n'),
  });
}

/**
 * O aviso que abre toda saudação: atendimento automático, e o pedido só vale
 * depois da mensagem de confirmação.
 *
 * Só em português, por decisão do dono — em inglês e espanhol a saudação sai
 * como sempre. Por isso a checagem é explícita e não passa por `t(lang, ...)`:
 * o fallback do i18n é o inglês, e um dia alguém traduziria sem querer.
 */
function comAviso(lang, saudacao) {
  if (lang !== 'pt') return saudacao;
  return `${t('pt', 'aviso_atendimento')}\n\n${saudacao}`;
}

function buildWelcome(lang) {
  return comAviso(lang, t(lang, 'welcome', {
    nome: process.env.BUSINESS_NAME || 'nossa hamburgueria',
    areas: buildAreas(lang),
  }));
}

/** Mesmo texto de `welcome`, sem o parágrafo numerado — os botões o substituem. */
function buildWelcomeButtons(lang) {
  return comAviso(lang, t(lang, 'welcome_buttons', {
    nome: process.env.BUSINESS_NAME || 'nossa hamburgueria',
    areas: buildAreas(lang),
  }));
}

/**
 * Carrega o cadastro do cliente pelo telefone.
 * Retorna false se for a primeira vez que esse número escreve.
 */
async function loadKnownCustomer(session) {
  let customer = null;
  try {
    customer = await db.getCustomerByPhone(session.phone);
  } catch (err) {
    log.error({ evt: 'erro', err }, 'falha ao buscar cliente no banco');
  }

  if (!customer?.name) return false;

  session.customerId = customer.id;
  session.lang = customer.lang || 'pt';
  session.name = customer.name;
  session.email = customer.email;

  try {
    // Só pedido do WhatsApp: o do site não comprova o telefone (auditoria 10/2026).
    let doSite = [];
    try { doSite = await require('../../services/origem-pedidos').idsDoSite(); } catch (_) { doSite = []; }
    const last = await db.getLastDeliveryOrderDoWhatsapp(session.phone, doSite);
    if (last) {
      session.lastAddress = last.address;
      session.lastCityId = delivery.getCities().find(
        (c) => c.label === last.city
      )?.id;
    }
  } catch (err) {
    log.error({ evt: 'erro', err }, 'falha ao buscar o último pedido');
  }

  // O que ele comeu da última vez — somente para quando ELE pedir para repetir.
  // Falha em silêncio de propósito: não saber o pedido anterior custa uma
  // sugestão, e não atender o cliente custa a venda.
  try {
    const feito = await db.getUltimoPedidoFeito(session.phone);
    const itens = Array.isArray(feito?.items_json) ? feito.items_json : [];
    if (itens.length) session.lastItems = itens;
  } catch (err) {
    log.error({ evt: 'erro', err }, 'falha ao buscar os itens do último pedido');
  }

  return true;
}

/**
 * Estado LANGUAGE.
 *
 * Na primeira mensagem tenta reconhecer o cliente: se já comprou antes,
 * pula idioma e cadastro e vai direto à escolha de entrega.
 */
async function handle(session, text, send) {
  const ordertype = require('./ordertype');
  const ia = require('../../ai/provider');
  const agente = require('../../ai/agente');

  session.greeted = true;
  session.lang = session.lang || PRE_LANG;

  const conhecido = await loadKnownCustomer(session);
  const lang = session.lang;
  if (require('./menu').isMenuRequest(text)) {
    await require('./menu').sendMainMenu(session, send);
    return;
  }
  if (['menu', 'cardapio', 'cardápio', 'catalogo', 'catálogo', 'carta'].includes(text.trim().toLowerCase())) {
    await require('./menu').presentMenu(session, send);
    return;
  }

  // ------------------------------------------------------------- sem IA
  //
  // Fluxo numerado: a saudação vai fundida na pergunta seguinte, porque
  // sozinha ela não pede nada e custaria uma mensagem em todo pedido.
  if (!ia.habilitada()) {
    await ordertype.ask(
      session,
      send,
      conhecido
        ? comAviso(lang, t(lang, 'welcome_back', { name: session.name }))
        : buildWelcome(lang)
    );
    return;
  }

  // ------------------------------------------------------------- com IA
  //
  // Daqui em diante quem conduz é o agente, e é `MENU` que faz o router
  // entregar o texto livre a ele.
  session.state = 'MENU';

  // Só "oi": saudação completa, com a pergunta e o menu digital.
  // "Boa noite / Gostaria de fazer um pedido", sem lanche, também (14/11).
  if (!String(text || '').trim() || ehSoSaudacao(text) || ehSoIntencaoDePedido(text)) {
    const saudacao = conhecido
        ? comAviso(lang, t(lang, 'welcome_back_ia', { name: session.name }))
        : buildWelcome(lang);
    // Sem o "Abra o menu digital" do catálogo (dono, 09/10): na saudação o
    // convite é só o site. O catálogo segue nas outras falas.
    const boasVindas = require('../../services/site-link').acrescentar(saudacao, 'boas_vindas', lang);
    await send(boasVindas);
    agente.registrarSaudacao(session, boasVindas);
    return;
  }

  // Já chegou pedindo ("boa noite / 1 xtudo / 2 hot dog / para entrega"): a
  // saudação vai curta e colada na primeira resposta ao pedido. Antes saía a
  // completa, com "O que vai querer hoje?" e o link do menu — pergunta que o
  // cliente tinha acabado de responder, e que parecia o bot sem ter lido.
  const curta = comAviso(lang, conhecido
    ? t(lang, 'welcome_back_curta', { name: session.name })
    : t(lang, 'welcome_curta', { nome: process.env.BUSINESS_NAME || 'nossa hamburgueria' }));
  agente.registrarSaudacao(session, curta);
  let saudou = false;
  const comSaudacao = async (mensagem) => {
    if (saudou) return send(mensagem);
    saudou = true;
    return send(`${curta}\n\n${mensagem}`);
  };

  const guiado = require('../../ai/guiado');
  // Primeira mensagem da conversa: se o fluxo guiado não entender nada, ele
  // pergunta "O que vai querer hoje?" em vez de "Não entendi" ("Oka", 01/12).
  session.primeiraMensagem = true;
  let tratouGuiado;
  try {
    tratouGuiado = guiado.ligado() && await guiado.atender(session, text, comSaudacao);
  } finally {
    delete session.primeiraMensagem;
  }
  const tratou = tratouGuiado ||
    await agente.conversar(session, text, comSaudacao) ||
    // Provedor indisponível: pedidos inequívocos ainda entram, mas esta é rede,
    // não a primeira escolha para texto livre.
    await require('../../services/pedido-texto').atender(session, text, comSaudacao);
  if (!tratou) await comSaudacao(t(lang, 'not_understood'));
  else if (!saudou) await send(curta);
}

// ------------------------------------------------- trocar de idioma depois

/**
 * Refaz a pergunta de idioma no meio da conversa.
 *
 * Sem isto, quem tocasse na bandeira errada não tinha saída: o `0` preserva o
 * idioma de propósito, e depois do primeiro pedido a escolha fica gravada em
 * `customers.lang` — o erro acompanhava o cliente em todos os pedidos
 * seguintes. A única alternativa era esperar a sessão expirar, o que não serve
 * para alguém em pé na frente do truck.
 */
async function askLanguageAgain(session, send) {
  session.state = 'LANGUAGE_SWITCH';

  const corpo = t(session.lang || PRE_LANG, 'language_switch');
  const enviou = await notify.sendButtons(session.phone, {
    body: corpo,
    buttons: LANG_BUTTONS,
  });

  if (!enviou) {
    await send(
      [corpo, '', ...LANG_BUTTONS.map((b, i) => `${i + 1}. ${b.title}`)].join('\n')
    );
  }
}

/**
 * Estado LANGUAGE_SWITCH — a resposta da troca.
 *
 * Depois de trocar, a conversa retoma pelo mesmo caminho de sempre: com
 * carrinho vai ao checkout, que cobra o que faltar já no idioma novo; sem
 * carrinho, volta ao cardápio. Não se tenta reconstruir a tela exata onde ele
 * estava — a próxima pergunta chega traduzida, que é o que ele pediu.
 */
async function handleSwitch(session, text, send) {
  const lang = LANG_MAP[text.trim()];

  if (!lang) {
    await askLanguageAgain(session, send);
    return;
  }

  session.lang = lang;

  // Combo pela metade não sobrevive à troca: a pergunta da carne já foi feita
  // no idioma antigo, e retomá-la traduzida no meio confundiria mais que
  // refazer. O que já estava no carrinho fica.
  const tinhaPendente = Boolean(session.pendingItem) || (session.pendingCombos || []).length > 0;
  session.pendingItem = null;
  session.pendingCombos = [];
  session.pendingItemQueue = [];

  if (tinhaPendente) {
    await require('./menu').presentMenu(session, send);
    return;
  }

  await require('./order').resumeAfterDelivery(session, send);
}

module.exports = { handle, buildWelcome, comAviso, askLanguageAgain, handleSwitch };
