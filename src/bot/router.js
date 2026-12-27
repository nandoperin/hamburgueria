const { t } = require('../i18n');
const log = require('../log');
const entrada = require('../entrada');
const session = require('./session');
const vazao = require('./vazao');
const schedule = require('../services/schedule');

const welcome = require('./handlers/welcome');
const profile = require('./handlers/profile');
const ordertype = require('./handlers/ordertype');
const menu = require('./handlers/menu');
const order = require('./handlers/order');
const admin = require('./handlers/admin');
const catalogorder = require('./handlers/catalogorder');
const cancel = require('./handlers/cancel');
const db = require('../db/queries');
const ia = require('../ai/provider');
const agente = require('../ai/agente');
const atendimento = require('../services/atendimento');
const notify = require('./notify');

/**
 * Estados em que a IA conduz a conversa.
 *
 * Era só `MENU` e `ORDER` — a lista de quando a IA apenas montava o carrinho e
 * passava o checkout para a máquina de estados. Depois que ela ganhou
 * `definir_entrega`, `definir_cidade`, `definir_endereco` e `definir_cadastro`,
 * essa lista virou uma armadilha: bastava o estado sair de MENU/ORDER uma vez
 * para o modelo nunca mais ser chamado, e o cliente terminava o pedido num
 * formulário que pergunta um campo por vez e ignora o que ele já disse.
 *
 * ## Onde a fronteira fica, e por quê
 *
 * Entram os estados de **coleta**: perguntar cidade, rua e nome é conversa, e a
 * IA tem ferramenta para cada um — inclusive para pegar os três de uma frase só
 * ("é pra Chelsea, rua tal 123, sou a Maria"), que é a razão de existir do bot.
 *
 * No resumo, confirmações exatas continuam determinísticas; perguntas,
 * correções e confirmações em linguagem natural passam pela IA, que só pode
 * efetivar o pedido pela ferramenta protegida. Em `PAYMENT_PENDING`, a IA
 * conversa sem ferramenta alguma: ela não altera carrinho, preço ou pagamento.
 *
 * Se a IA falhar em qualquer um destes, `conversar` devolve false e o `switch`
 * lá embaixo atende o estado do jeito antigo. A rede continua armada.
 */
const ESTADOS_DA_IA = [
  'MENU', 'ORDER', 'ORDER_TYPE', 'DELIVERY_CITY', 'ADDRESS', 'PROFILE', 'CONFIRM',
  'PAYMENT_METHOD', 'CASH_CHANGE',
];

// "reiniciar" sempre recomeça o pedido em montagem. O "0" entra aqui porque é
// o que as mensagens oferecem ao cliente ("digite 0 para recomeçar") — antes
// ele só reabria o cardápio, o que não era recomeçar coisa nenhuma. Para voltar
// ao cardápio sem perder o carrinho existe "menu".
const RESET_WORDS = [
  '0', 'reiniciar', 'restart', 'reset', 'recomecar', 'recomeçar',
];

// "cancelar" é ambíguo: pode ser desistir do carrinho ou cancelar um pedido já
// fechado, com estorno. Quem decide é existir pedido em aberto no banco.
const CANCEL_WORDS = [
  'cancelar', 'cancel', 'cancelar pedido', 'cancel order', 'cancelar pedido',
];

// Saída para quem não quer o endereço assumido do pedido anterior (ver
// ordertype.js) — só faz sentido para quem já escolheu delivery.
const CHANGE_ADDRESS_WORDS = [
  'trocar endereco', 'trocar endereço', 'mudar endereco', 'mudar endereço',
  'change address', 'cambiar direccion', 'cambiar dirección',
];

// Depois do link de pagamento o pedido está fechado. Uma saudação ou pedido
// explícito de "novo pedido" começa outro, em vez de cair no FAQ.
const NEW_ORDER_WORDS = [
  'oi', 'ola', 'olá', 'bom dia', 'boa tarde', 'boa noite',
  'hi', 'hello', 'hey', 'hola', 'buenas',
  'novo pedido', 'new order', 'nuevo pedido', 'pedir', 'order',
];
/**
 * "Quero acrescentar mais coisas" com um pedido esperando comprovante.
 *
 * Isto ia para o FAQ, e o FAQ casa por palavra-chave: "acrescentar" batia com
 * a pergunta sobre **ingredientes** e o cliente recebia *"Tirar ingrediente é
 * grátis, acrescentar tem preço"* — resposta correta para outra pergunta. Num
 * teste real foi o que aconteceu.
 *
 * A causa é o estado: em PAYMENT_PENDING as palavras do cliente são sobre o
 * pedido dele, não dúvidas da casa, e o casamento solto erra mais do que
 * acerta. Aqui a resposta é a verdade — o pedido está fechado, o valor do
 * Zelle já foi passado, item novo não entra nele — mais as duas saídas reais.
 *
 * Expressão e não lista exata porque isso vem em frase ("quero acrescentar
 * mais coisas", "dá pra adicionar uma coca?"), não em palavra solta.
 */
const MAIS_ITENS_RE =
  /acrescent|adicion|(mais|outro|outra) (coisa|item|itens|lanche|pedido)|quero mais|pedir mais|add (more|another)|more item|agregar|añadir|anadir/i;

// Tocar na bandeira errada acontece, e antes disto não havia saída — nem o "0"
// desfaz, porque ele preserva o idioma de propósito. Comparação exata, como nas
// listas acima: assim "vocês falam outro idioma?" continua indo para o FAQ.
const LANGUAGE_WORDS = [
  'idioma', 'idiomas', 'language', 'languages', 'lengua', 'lenguaje',
];

// "menu" vale em qualquer estado, e não só navegando.
//
// O rodapé do FAQ promete que ele volta ao cardápio; antes disto, quem digitasse
// "menu" enquanto o bot pedia o nome ficava **chamado Menu**. Toda saída que a
// gente ensina ao cliente precisa funcionar de onde ele estiver quando lê.
//
// Diferente do "0": este preserva o carrinho, é só navegação.
const MENU_WORDS = ['menu', 'manu', 'cardapio', 'cardápio', 'carta', 'catalogo', 'catálogo'];

const BATATA_FRITA_RE = /\b(?:batata|patata)s?[\s-]+fritas?\b/i;

// Palavras que acompanham o troco sem acrescentar pedido nenhum.
const RODEIO_DO_TROCO = new Set([
  'troco', 'pra', 'para', 'p', 'de', 'do', 'o', 'um', 'uma', 'e', 'eu', 'me', 'vou', 'vai',
  'traz', 'traga', 'trazer', 'leva', 'levar', 'manda', 'mandar', 'tem', 'ter', 'com',
  'preciso', 'precisa', 'precisar', 'quero', 'favor', 'por', 'pfv', 'pf', 'porfavor',
  'reais', 'dolares', 'dollars', 'bucks', 'ok', 'obrigado', 'obrigada', 'se', 'possivel',
]);

/** A mensagem só fala de troco? Tirando "troco", valores e rodeio, não sobra nada. */
function soFalaDeTroco(texto) {
  const palavras = String(texto || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  if (!palavras.includes('troco')) return false;
  return palavras.every((p) => RODEIO_DO_TROCO.has(p) || /^\d+$/.test(p));
}

const COMMAND_WORDS = [
  '0', 'menu', 'carrinho', 'cart', 'carrito',
  'finalizar', 'checkout', 'pagar', 'done', 'pay', 'finish', 'listo',
  'sim', 's', 'yes', 'y', 'não', 'nao', 'n', 'sí', 'si',
  'pular', 'skip', 'saltar',
];

/** Mensagem de "fechado" nos 3 idiomas — o cliente pode não ter escolhido um ainda. */
function closedMessage() {
  return [t('pt', 'closed'), t('en', 'closed'), t('es', 'closed')].join('\n\n');
}

/**
 * Ponto de entrada de toda mensagem recebida.
 *
 * O escopo de log abre aqui e vale até a resposta sair: daqui para dentro,
 * qualquer linha registrada — de qualquer handler, a qualquer profundidade —
 * já sai com o telefone deste cliente. Ver `src/log.js`.
 *
 * @param {string} phone  número do remetente (só dígitos)
 * @param {string} text   corpo da mensagem
 * @param {Function} send  async (texto) => envia resposta ao cliente
 */
async function route(phone, text, send, opcoes = {}) {
  if (!agrupavel(phone, opcoes)) {
    return emFila(phone, () => log.contexto({ phone }, () => rotear(phone, text, send, opcoes)));
  }
  return agrupar(phone, text, send, opcoes);
}

// --------------------------------------------- uma mensagem de cada vez
//
// O WhatsApp entrega cada mensagem como um evento, e o bot tratava todos ao
// mesmo tempo. Quem digita picado — "boa noite" / "1 xtudo" / "2 hot dog" /
// "1 coca" / "para entrega", em cinco balões — disparava cinco atendimentos
// simultâneos sobre a mesma sessão: três boas-vindas seguidas (os balões que
// chegavam enquanto a primeira ainda consultava o cadastro também caíam na
// saudação), o histórico da IA embaralhado e o X-Tudo perdido no caminho.
// Reproduzido em 17/09 com banco e IA simulados: carrinho vazio no fim.
//
// Duas camadas:
//   emFila   — as mensagens de um telefone são atendidas em ordem, uma de cada
//              vez. Vale para texto, carrinho do catálogo, foto e áudio.
//   agrupar  — no começo da conversa, balões que chegam com menos de
//              AGRUPAR_MS entre si viram uma mensagem só, como se o cliente
//              tivesse escrito tudo junto (e esse caso já funciona).

const cadeias = new Map();

function emFila(phone, tarefa) {
  const anterior = cadeias.get(phone) || Promise.resolve();
  const atual = anterior.catch(() => {}).then(tarefa);
  cadeias.set(phone, atual);
  // Solta a referência quando a fila esvazia: sem isto o Map guardaria um
  // telefone por cliente atendido desde o boot.
  atual.catch(() => {}).then(() => { if (cadeias.get(phone) === atual) cadeias.delete(phone); });
  return atual;
}

/**
 * Espera entre balões da mesma rajada.
 *
 * 1,5 s cobre quem digita e envia linha por linha sem atrasar demais quem manda
 * uma mensagem só. Nos testes é zero: eles aguardam cada mensagem e contam as
 * respostas, e esperar ali só deixaria a suíte lenta sem testar nada a mais.
 */
function janelaMs() {
  if (process.env.NODE_ENV === 'test' && process.env.AGRUPAR_MS == null) return 0;
  const n = Number(process.env.AGRUPAR_MS ?? 1500);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Só junta balões enquanto o pedido ainda não começou.
 *
 * Depois disso, juntar vira risco: "sim" + "obrigado" no resumo virariam
 * "sim\nobrigado", e a confirmação exata não reconheceria mais o "sim". Lá
 * vale só a fila, que já garante a ordem.
 */
function agrupavel(phone, opcoes) {
  if (!janelaMs()) return false;
  if (Object.keys(opcoes || {}).some((k) => k !== 'citada')) return false;
  const sess = session.peek(phone);
  if (!sess || sess.state === 'LANGUAGE') return true;
  return ['MENU', 'ORDER'].includes(sess.state) && !(sess.cart || []).length;
}

const lotes = new Map();

function agrupar(phone, text, send, opcoes) {
  return new Promise((resolve, reject) => {
    let lote = lotes.get(phone);
    if (!lote) {
      lote = { textos: [], citada: null, send, esperando: [], timer: null };
      lotes.set(phone, lote);
    }
    lote.textos.push(text);
    if (opcoes?.citada) lote.citada = opcoes.citada;
    lote.send = send;
    lote.esperando.push({ resolve, reject });

    clearTimeout(lote.timer);
    lote.timer = setTimeout(() => {
      lotes.delete(phone);
      const texto = lote.textos.join('\n');
      const extras = lote.citada ? { citada: lote.citada } : {};
      emFila(phone, () => log.contexto({ phone }, () => rotear(phone, texto, lote.send, extras)))
        .then(
          (v) => lote.esperando.forEach((p) => p.resolve(v)),
          (e) => lote.esperando.forEach((p) => p.reject(e))
        );
    }, janelaMs());
  });
}

/** `horario: false` deixa passar fora do horário (reclamação, atendimento). */
async function liberarEntrada(phone, send, { horario = true } = {}) {
  if (!admin.isAdminPhone(phone)) {
    const decisao = vazao.avaliar(phone);
    if (decisao === 'silencio') return false;
    if (decisao === 'avisar') {
      await send(t(session.get(phone).lang || 'pt', 'too_many_messages'));
      return false;
    }
  }

  if (horario && !schedule.isOpen()) {
    log.info({ evt: 'fechado' }, 'fora do horário — respondido e encerrado');
    await send(closedMessage());
    return false;
  }
  return true;
}

async function rotear(phone, text, send, opcoes = {}) {
  // Antes do log, e não depois: a linha abaixo escreve o texto do cliente no
  // terminal do dono, e sequência de controle vinda de fora repinta ou apaga o
  // que ele está lendo. Daqui para dentro nenhum handler vê byte de comando —
  // nem o que monta a comanda, onde `ESC` significa "corte o papel". Ver
  // `src/entrada.js`.
  const body = entrada.limpar(text);
  if (!body) return;

  // O balão que ele citou com o "responder" do WhatsApp. Passa pela mesma
  // limpeza do corpo: é texto de fora, mesmo tendo saído daqui.
  const citada = entrada.curto(entrada.limpar(opcoes.citada || ''), 240);

  log.info(
    { evt: 'msg', texto: log.texto(body), ...(citada ? { citou: log.texto(citada) } : {}) },
    'mensagem recebida'
  );

  // Comandos de admin passam antes de tudo — inclusive fora do horário, e sem
  // teto de vazão: o dono conferindo pedido na correria não pode ser calado
  // pela própria defesa.
  if (opcoes.permitirAdmin !== false && await admin.handle(phone, body, send)) return;

  // Reclamação, estorno e "falar com atendente" vão para uma pessoa — mesmo
  // com a loja fechada: quem reclama costuma escrever depois da entrega, e o
  // dono precisa saber. Ver `services/atendimento.js`.
  const sess = session.get(phone);
  const pessoa = atendimento.precisa(phone, body, sess);
  if (!opcoes.entradaLiberada && !await liberarEntrada(phone, send, { horario: !pessoa })) return;
  // No áudio, a vazão já foi conferida. Só após transcrever sabemos se é uma
  // reclamação (passa mesmo fechado) ou uma compra (mantém o horário da loja).
  if (opcoes.entradaLiberada && !pessoa && !schedule.isOpen()) {
    log.info({ evt: 'fechado' }, 'fora do horário — respondido e encerrado');
    await send(closedMessage());
    return;
  }
  if (pessoa && await atendimento.tratar({ phone, texto: body, send, sess })) return;

  const lower = body.toLowerCase();

  // Cancelamento vem antes da escolha de idioma de propósito: a sessão expira
  // em 30 minutos, o pedido dura muito mais. Quem pediu há uma hora e volta
  // para cancelar chega com sessão nova — e cairia no menu de idioma, sem
  // conseguir cancelar nunca.
  if (CANCEL_WORDS.includes(lower)) {
    const aberto = await db.getActiveOrderByPhone(phone);
    // Só o pedido do atendimento de agora: o #55 da semana passada fazia o
    // "cancelar" do carrinho virar "esse pedido não pode ser cancelado"
    // (dono, 20/09).
    const doDia = cancel.doAtendimentoDeAgora(aberto);
    const fechado = doDia &&
      (aberto.status !== 'pending' || sess.state === 'PAYMENT_PENDING');

    if (fechado) {
      await cancel.handleCustomerCancel(sess, send);
      return;
    }
  }

  // Troco não é tratado (decisão do dono, 18/09): "troco pra 60", "traz troco
  // pra 50", "preciso de troco" ouvem só "Ok". Antes da IA, para ela não
  // transformar troco em pagamento, valor ou pergunta.
  if (soFalaDeTroco(body)) {
    log.info({ evt: 'troco' }, 'mensagem só sobre troco — respondido ok');
    await send(t(sess.lang || 'pt', 'guiado_ok'));
    return;
  }

  // "Tem foto do X Tudão?": manda a foto do painel, sem mexer no pedido (dono, 26/12).
  if (await require('../services/pedido-foto').tratar(sess, body, send)) return;

  if (BATATA_FRITA_RE.test(body)) {
    // O menu digital é o site (dono, 07/11): o catálogo do WhatsApp falha desde
    // 08/10. Com o site desligado, o link do catálogo de antes.
    const linkSite = require('../services/site-link').url();
    const link = linkSite || notify.catalogLink();
    await send(
      'Não vendemos Batata Frita. Gostaria de outra coisa?' +
      (link ? `\n\n${linkSite ? 'Escolha pelo menu digital' : 'Acesse o menu digital'}:\n${link}` : '')
    );
    return;
  }

  if (sess.state === 'LANGUAGE') {
    await welcome.handle(sess, body, send);
    return;
  }

  // Vale em qualquer ponto da conversa, menos na própria escolha de idioma —
  // ali as bandeiras já estão na tela.
  if (LANGUAGE_WORDS.includes(lower)) {
    await welcome.askLanguageAgain(sess, send);
    return;
  }

  if (menu.isMenuRequest(body)) {
    await menu.sendMainMenu(sess, send);
    return;
  }
  if (MENU_WORDS.includes(lower)) {
    await menu.presentMenu(sess, send);
    return;
  }

  // Sem pedido fechado, "cancelar" encerra esta conversa e descarta o
  // carrinho. A próxima mensagem cria uma sessão limpa e pode trazer um novo
  // pedido inteiro — não emenda o cliente no meio do fluxo que ele abandonou.
  if (CANCEL_WORDS.includes(lower)) {
    const lang = sess.lang || 'pt';
    session.clear(phone);
    await send(t(lang, 'flow_cancelled'));
    return;
  }

  if (RESET_WORDS.includes(lower)) {
    // O "0" depois de um pedido fechado não cancela nada: o pedido segue na
    // cozinha. A resposta precisa dizer isso (dono, 18/09 — dizia "Pedido
    // cancelado" e o #162 saiu normalmente).
    const fechado = ['ORDER_COMPLETE', 'PAYMENT_PENDING'].includes(sess.state) && sess.orderId
      ? sess.orderId : null;
    const fresh = session.reset(phone);

    // Com a IA ligada, recomeçar também continua sendo conversa. O carrinho
    // já foi zerado por `reset`; o agente apenas confirma e pergunta o que o
    // cliente quer pedir. A lista numerada permanece como fallback quando a
    // IA estiver desligada ou indisponível.
    if (ia.habilitada()) {
      fresh.state = 'MENU';
      // Fluxo guiado: recomeçar é resposta fixa, sem IA (auditoria de 18/09).
      if (require('../ai/guiado').ligado()) {
        await send(fechado
          ? t(fresh.lang || 'pt', 'guiado_novo_pedido', { order_id: fechado })
          : t(fresh.lang || 'pt', 'guiado_recomecar'));
        return;
      }
      if (await agente.reiniciar(fresh, send)) return;
    }

    await send(t(fresh.lang, 'order_cancelled'));
    await ordertype.ask(fresh, send);
    return;
  }

  // Escape hatch do endereço — e da cidade — assumidos em ordertype.js.
  //
  // Pergunta a cidade antes da rua porque quem se mudou pode ter mudado de
  // cidade, e a taxa muda com ela. Antes daqui só se trocava a rua: a taxa de
  // Everett seguiria valendo para uma entrega em Chelsea, o que passava
  // despercebido enquanto a cidade era sempre perguntada.
  if (!ia.habilitada() && CHANGE_ADDRESS_WORDS.includes(lower) && sess.orderType === 'delivery') {
    // Zerar o anterior é o que impede o endereço de ser reassumido se ele
    // escolher a mesma cidade de novo — que anularia o pedido de troca.
    sess.address = null;
    sess.lastAddress = null;
    sess.lastCityId = null;
    sess.city = null;
    await ordertype.askCity(sess, send);
    return;
  }

  if (['PAYMENT_PENDING', 'ORDER_COMPLETE'].includes(sess.state) && NEW_ORDER_WORDS.includes(lower)) {
    const fresh = session.reset(phone);

    /**
     * Com a IA ligada, quem conduz é ela — inclusive aqui.
     *
     * Este caminho ficou para trás quando a IA assumiu a conversa: ele chamava
     * `ordertype.ask`, e o cliente que dissesse "olá" depois de um pedido em
     * aberto recebia o menu numerado — *"Como você quer receber seu pedido? 1
     * entrega, 2 retirada"* — no meio de um bot que conversa. Relatado assim,
     * num teste real: "chatbot, retire".
     *
     * A saudação também era a errada: `welcome_back` traz o rodapé de troca de
     * idioma, que existe para o fluxo de botões e não faz sentido aqui. A
     * versão para a IA (`welcome_back_ia`) é a que o dono descreveu — nome,
     * "que bom te ver de novo", e a pergunta aberta.
     */
    if (ia.habilitada()) {
      fresh.state = 'MENU';
      const saudacao = fresh.name
          ? welcome.comAviso(fresh.lang, t(fresh.lang, 'welcome_back_ia', { name: fresh.name }))
          : welcome.buildWelcome(fresh.lang);
      await send(saudacao);
      agente.registrarSaudacao(fresh, saudacao);
      return;
    }

    // Fundida na pergunta seguinte, como em toda saudação — este caminho tinha
    // escapado do enxugamento e ainda gastava uma mensagem só para dizer "olá".
    const saudacao = fresh.name
      ? t(fresh.lang, 'welcome_back', { name: fresh.name })
      : null;
    await ordertype.ask(fresh, send, saudacao);
    return;
  }

  if (await require('../services/mais-itens').responder(sess, body, send)) return;

  // Sim/não puros no resumo são o aceite formal exibido pelos botões. A ação
  // continua determinística; respostas maiores, perguntas e correções seguem
  // para a IA logo abaixo.
  if (sess.state === 'CONFIRM' && order.confirmacaoExata(sess.lang, body)) {
    await order.handleConfirm(sess, body, send);
    return;
  }

  // O mesmo para "Cash (c) ou Zelle (z)?": resposta curta é do código (25/09).
  const pagamentoCurto = sess.state === 'PAYMENT_METHOD' && order.escolhaDePagamento(body);
  if (pagamentoCurto) {
    await order.handlePayment(sess, body, send, { method: pagamentoCurto });
    return;
  }

  // Promoção conhecida por quem já compra aqui não pode furar o calendário
  // só porque foi pedida pelo nome. A frase é livre; preço e validade são regra
  // de negócio e ficam no código, antes da IA.
  if (['MENU', 'ORDER'].includes(sess.state)) {
    const promotions = require('../services/promotions');
    if (promotions.mencionada(body) && !promotions.ativa()) {
      await send(promotions.mensagemIndisponivel(sess.lang || 'pt'));
      return;
    }
  }

  // "Complementos" e "adicionais" são os mesmos produtos. A lista é
  // exibida pelo cardápio; depois da escolha por número, o retorno continua
  // sendo para a IA pelo handleSelection já existente.
  if (['MENU', 'ORDER'].includes(sess.state) && menu.isAdditionalRequest(body)) {
    if (await menu.sendAdditionalMenu(sess, send)) return;
  }

  // "finalizar" e "carrinho" valem em qualquer ponto da navegação — sem isso
  // o cliente fica preso ao voltar para o cardápio depois de montar o pedido.
  if (['MENU', 'ORDER'].includes(sess.state)) {
    // O atalho de fechamento só vale com a IA fora.
    //
    // Com ela ligada, este `if` era uma porta de mão única: "finalizar" caía em
    // `startCheckout`, que muda o estado para ORDER_TYPE/ADDRESS/PROFILE — e a
    // partir daí `sess.state` deixava de ser MENU/ORDER, a condição da IA logo
    // abaixo nunca mais era verdadeira, e o modelo saía de cena **para o resto
    // da conversa**. O cliente vinha conversando e, na hora de fechar, topava
    // com "📍 Para qual cidade é a entrega?" seguido de "📍 Informe seu endereço
    // completo" — perguntando um campo por vez e ignorando o que ele já tinha
    // dito na mesma frase, porque a máquina de estados não lê texto livre.
    //
    // Era resquício do desenho anterior, em que a IA montava o carrinho e
    // entregava o checkout ao fluxo numerado. Desde `finalizar_pedido` a IA
    // conduz até o resumo, e ela tem ferramenta para cada campo.
    if (!ia.habilitada() && order.isCheckoutWord(sess.lang, lower)) {
      await order.startCheckout(sess, send);
      return;
    }
    if (['carrinho', 'cart', 'carrito'].includes(lower)) {
      await order.showCart(sess, send);
      return;
    }
  }

  // A etapa de preparo vai primeiro à IA quando ela está disponível. O
  // reconhecedor curto fica preservado para contingência.
  let preparoPendenteParaIA = false;
  if (['ORDER', 'MENU'].includes(sess.state)) {
    const preparo = require('../services/preparo-salsicha');
    // No fluxo guiado a resposta curta ("a parte", "junto") é do código: a
    // leitora não sabe responder o preparo da salsicha.
    preparoPendenteParaIA = ia.habilitada() && !require('../ai/guiado').ligado() && Boolean(preparo.pendente(sess));
    if (!preparoPendenteParaIA) {
      const resposta = preparo.responder(sess, body);
      if (resposta) {
        sess.menuSelection = null;
        if (!resposta.ok) { await send(resposta.erro); return; }
        const proxima = preparo.pergunta(sess) || require('../ai/tools').mensagemColeta(sess);
        if (proxima) { await send(proxima); agente.registrarSaudacao(sess, proxima); }
        else await order.mostrarResumo(sess, send);
        return;
      }
    }
    // Enquanto o cliente escolhe em qual dos lanches vai uma salsicha avulsa,
    // um nome como "x-tudo" é resposta à pergunta atual, não um novo produto.
    // Com IA ligada, todas as variações e perguntas desse trecho vão ao modelo;
    // o reconhecedor local permanece apenas como contingência sem IA.
  }

  if (!preparoPendenteParaIA && await menu.handleSelection(sess, body, send)) return;

  // Texto livre pertence primeiro à IA. O reconhecedor local vem depois como
  // rede para pedido claro quando o provedor estiver fora — não como conversa
  // principal. Preço e validação continuam no código pelas ferramentas.
  // O fluxo antigo abaixo continua reservado ao modo AI_ENABLED=off.
  if (ia.habilitada() && ESTADOS_DA_IA.includes(sess.state)) {
    // A conversa saiu da seleção exibida. Não reaproveite números antigos
    // como opções depois de perguntar preparo, nome ou endereço.
    if (sess.menuSelection) {
      agente.registrarSaudacao(sess, 'Última lista exibida (posição: id): ' +
        sess.menuSelection.ids.map((id, i) => `${i + 1}: ${id}`).join('; '));
      sess.menuSelection = null;
    }
    const guiado = require('../ai/guiado');
    const tratou = (guiado.ligado() && await guiado.atender(sess, body, send, { citada })) ||
      await agente.conversar(sess, body, send, { citada });
    if (tratou) return;
    if (await require('../services/mais-itens').responder(
      sess, body, send, { forcar: true }
    )) return;
    if (preparoPendenteParaIA) {
      const preparo = require('../services/preparo-salsicha');
      const resposta = preparo.responder(sess, body);
      if (resposta) {
        sess.menuSelection = null;
        if (!resposta.ok) { await send(resposta.erro); return; }
        const proxima = preparo.pergunta(sess) || require('../ai/tools').mensagemColeta(sess);
        if (proxima) { await send(proxima); agente.registrarSaudacao(sess, proxima); }
        else await order.mostrarResumo(sess, send);
        return;
      }
    }
    if (await require('../services/pedido-texto').atender(sess, body, send)) return;
    // IA indisponível ou resposta vazia não é autorização para reabrir o
    // formulário/menu antigo. Preserva estado, endereço e carrinho.
    await send(t(sess.lang || 'pt', 'not_understood'));
    return;
  }

  // O pedido já está fechado, mas o cliente continua podendo perguntar em
  // linguagem natural. A IA responde sem ferramentas: não consegue alterar
  // carrinho, confirmar pagamento nem criar desconto nesta etapa.
  if (sess.state === 'PAYMENT_PENDING') {
    // Fluxo guiado ligado: aqui não há IA conversando. Em 18/09 o agente
    // antigo, sem ferramentas, inventou um "Pedido #160" com lanche que não
    // existe e mandou JSON de ferramenta ao cliente. As respostas são fixas.
    if (ia.habilitada() && !require('../ai/guiado').ligado() && await agente.conversarPagamento(sess, body, send)) return;
    // Observação sobre o pedido ("entregar às 11"): equipe + impressora (13/12).
    if (!MAIS_ITENS_RE.test(body) &&
        await require('../services/observacao-pedido').tratarPedidoFechado(sess, body, send)) return;
    await send(MAIS_ITENS_RE.test(body)
      ? t(sess.lang, 'payment_pending_more', { order_id: sess.orderId || '' })
      : t(sess.lang, 'payment_pending_waiting', { order_id: sess.orderId || '' }));
    return;
  }

  if (await require('../services/pedido-texto').atender(sess, body, send)) return;

  // Pedido fechado e pago: observação vai para a equipe e sai impressa com o
  // número do pedido, em vez da frase pronta (#1365, 10/12).
  if (sess.state === 'ORDER_COMPLETE' &&
      await require('../services/observacao-pedido').tratarPedidoFechado(sess, body, send)) return;

  try {
    switch (sess.state) {
      case 'LANGUAGE_SWITCH':
        await welcome.handleSwitch(sess, body, send);
        return;
      case 'PROFILE':
        await profile.handle(sess, body, send);
        return;
      case 'ORDER_TYPE':
        await ordertype.handle(sess, body, send);
        return;
      case 'DELIVERY_CITY':
        await ordertype.handleCity(sess, body, send);
        return;
      case 'ADDRESS':
        await order.handleAddress(sess, body, send);
        return;
      case 'MENU':
        await menu.handle(sess, body, send);
        return;
      case 'CHOOSING_OPTIONS':
        await menu.handleOption(sess, body, send);
        return;
      case 'CATALOG_OPTIONS':
        await catalogorder.handleChoice(sess, body, send);
        return;
      case 'ORDER':
        await order.handle(sess, body, send);
        return;
      case 'CONFIRM':
        await order.handleConfirm(sess, body, send);
        return;
      case 'PAYMENT_METHOD':
      case 'CASH_CHANGE':
        await order.handlePayment(sess, body, send);
        return;
      case 'PAYMENT_PENDING':
        await send(t(sess.lang, 'payment_pending_waiting', {
          order_id: sess.orderId || '',
        }));
        return;
      case 'ORDER_COMPLETE':
        // Retirada e cash fecham na confirmação; entrega Zelle, no comprovante.
        await send(t(sess.lang,
          sess.paymentMethod === 'zelle'
            ? (sess.orderType === 'pickup' ? 'zelle_pickup_order_complete' : 'zelle_order_complete')
            : 'cash_order_complete',
          { order_id: sess.orderId || '' }));
        return;
      default:
        session.reset(phone);
        await menu.sendMainMenu(sess, send);
        return;
    }
  } catch (err) {
    log.error(
      { evt: 'erro', err, estado: sess.state },
      'falha ao processar mensagem'
    );
    await send(t(sess.lang || 'pt', 'error_generic'));
  }
}

/**
 * Carrinho enviado pelo catálogo do WhatsApp.
 *
 * Chega como mensagem `type: "order"`, sem texto — por isso não passa por
 * `route()`. Não há comando de admin possível aqui, mas o horário vale igual.
 *
 * @param {string} phone
 * @param {object} catalogOrder  carrinho normalizado pelos adaptadores
 * @param {Function} send
 */
async function routeOrder(phone, catalogOrder, send) {
  return emFila(phone, () => log.contexto({ phone }, () => rotearCarrinho(phone, catalogOrder, send)));
}

async function rotearCarrinho(phone, catalogOrder, send) {
  log.info(
    { evt: 'carrinho', itens: (catalogOrder?.items || []).length },
    'carrinho recebido do catálogo'
  );

  // O carrinho conta no mesmo teto de mensagens que o texto e a foto
  // (auditoria do food truck, 10/2026): antes passava sem limite.
  if (!admin.isAdminPhone(phone)) {
    const decisao = vazao.avaliar(phone);
    if (decisao === 'silencio') return;
    if (decisao === 'avisar') {
      await send(t(session.get(phone).lang || 'pt', 'too_many_messages'));
      return;
    }
  }

  // Mandou carrinho: quer pedir. Se estava em atendimento humano, o bot volta.
  if (atendimento.encerrar(phone)) {
    log.info({ evt: 'atendimento', fase: 'carrinho' }, 'cliente voltou ao bot pelo catálogo');
  }

  if (!schedule.isOpen()) {
    log.info({ evt: 'fechado' }, 'fora do horário — respondido e encerrado');
    await send(closedMessage());
    return;
  }

  let sess = session.get(phone);

  // O ícone do catálogo fica no cabeçalho da conversa e no perfil do negócio,
  // então o cliente pode mandar um carrinho a qualquer momento — inclusive
  // depois de já ter fechado um pedido. Nesse caso é pedido novo, e não
  // continuação: sem isso o fluxo seguia com a entrega e o endereço do pedido
  // anterior, e chegava ao resumo sem perguntar nada.
  try {
    let validacaoPronta = null;
    const retiradaZelleConcluida = sess.state === 'ORDER_COMPLETE' &&
      sess.orderType === 'pickup' && sess.paymentMethod === 'zelle';
    if (sess.state === 'PAYMENT_PENDING' || retiradaZelleConcluida) {
      if ((sess.catalogOrderIds || []).includes(catalogOrder?.externalOrderId)) {
        await catalogorder.handleCartOrder(sess, catalogOrder, send);
        return;
      }

      validacaoPronta = catalogorder.validarPedido(catalogOrder);
      if (!validacaoPronta.ok) {
        await catalogorder.handleCartOrder(sess, catalogOrder, send, validacaoPronta);
        return;
      }
      sess = session.reset(phone);
    }

    await catalogorder.handleCartOrder(sess, catalogOrder, send, validacaoPronta);
  } catch (_err) {
    const origem = ['baileys', 'meta'].includes(catalogOrder?.source)
      ? catalogOrder.source
      : 'desconhecida';
    const itens = Array.isArray(catalogOrder?.items) ? catalogOrder.items.length : 0;
    log.contexto({}, () => log.error(
      { evt: 'carrinho', origem, code: 'carrinho_falhou', itens },
      'falha ao processar carrinho'
    ));
    await send(t(sess.lang || 'pt', 'error_generic'));
  }
}

/**
 * Anexo recebido de um cliente — hoje, o comprovante do Zelle.
 *
 * O nome diz imagem porque foi assim que nasceu; o PDF do banco entra pela
 * mesma porta, com o mesmo teto e a mesma decisão lá dentro.
 *
 * Não passa por `route()` porque não tem texto: nada a limpar em `entrada`,
 * nenhum comando a reconhecer, nenhum estado a despachar. O que **vale igual**
 * é o teto de vazão e o horário, e por isso os dois estão aqui — uma rajada de
 * imagens custa mais banda e mais memória que uma rajada de texto, não menos.
 *
 * Quem decide se o arquivo interessa é `comprovante.receber`: sem pedido
 * esperando o comprovante, ele é descartado e o cliente ouve que não era a
 * hora. É o que impede qualquer foto de virar comprovante de alguma coisa.
 *
 * @param {string} phone
 * @param {Buffer} buffer
 * @param {string} mimetype  o que o remetente DECLAROU — conferido lá dentro
 * @param {Function} send
 */
async function routeImagem(phone, buffer, mimetype, send) {
  return emFila(phone, () => log.contexto({ phone }, () => rotearImagem(phone, buffer, mimetype, send)));
}

async function rotearImagem(phone, buffer, mimetype, send) {
  log.info(
    { evt: 'imagem', bytes: buffer?.length || 0, tipo: mimetype },
    'imagem recebida'
  );

  // O dono não tem teto: ele pode estar mandando print de alguma coisa no meio
  // do serviço, e ser calado pela própria defesa seria o pior momento.
  if (!admin.isAdminPhone(phone)) {
    const decisao = vazao.avaliar(phone);
    if (decisao === 'silencio') return;
    if (decisao === 'avisar') {
      await send(t(session.get(phone).lang || 'pt', 'too_many_messages'));
      return;
    }
  }

  // Cliente em atendimento humano: a foto é do lanche errado, da embalagem,
  // do extrato — vai para os admins, não para a leitura de comprovante.
  if (await atendimento.repassarImagem({ phone, buffer, mimetype, send })) return;

  if (!schedule.isOpen()) {
    await send(closedMessage());
    return;
  }

  const sess = session.get(phone);
  const lang = sess.lang || 'pt';

  try {
    const comprovante = require('../services/comprovante');
    const tratou = await comprovante.receber({ phone, buffer, mimetype, lang, send, sess });

    // Imagem sem pedido esperando. Não é erro do cliente — ele pode ter mandado
    // foto do cardápio, ou se enganado de conversa. Uma frase basta; ignorar em
    // silêncio deixaria alguém achando que o comprovante foi aceito.
    if (!tratou) await send(t(lang, 'image_unexpected'));
  } catch (_err) {
    log.contexto({}, () => {
      log.error(
        { evt: 'imagem', code: 'processamento_falhou' },
        'falha ao tratar imagem recebida'
      );
    });
    await send(t(lang, 'error_generic'));
  }
}

/**
 * Transcreve áudio e entrega o texto ao fluxo normal da conversa. Comandos de
 * dono ficam bloqueados aqui: uma palavra mal reconhecida não pode executar
 * uma ação administrativa.
 */
async function routeAudio(phone, buffer, mimetype, seconds, send) {
  return emFila(phone, () => log.contexto({ phone }, async () => {
    log.info(
      { evt: 'audio', bytes: buffer?.length || 0, tipo: mimetype, segundos: seconds || 0 },
      'audio recebido'
    );

    if (!await liberarEntrada(phone, send, { horario: false })) return;

    const sess = session.get(phone);
    const lang = sess.lang || 'pt';
    try {
      const resultado = await require('../services/audio').transcrever({
        buffer,
        mimetype,
        seconds,
        lang,
        sess,
      });

      if (!resultado.ok) {
        const chave = resultado.motivo === 'duracao'
          ? 'audio_too_long'
          : resultado.motivo === 'tamanho'
            ? 'audio_too_big'
            : resultado.motivo === 'teto'
              ? 'audio_unavailable'
              : 'audio_not_understood';
        await send(t(lang, chave));
        return;
      }

      log.info(
        { evt: 'audio', code: 'transcrito', texto: log.texto(resultado.texto) },
        'audio transcrito'
      );
      await rotear(phone, resultado.texto, send, {
        entradaLiberada: true,
        permitirAdmin: false,
      });
    } catch (err) {
      log.contexto({}, () => log.error(
        { evt: 'audio', code: 'transcricao_falhou', err },
        'falha ao transcrever audio recebido'
      ));
      await send(t(lang, 'audio_not_understood'));
    }
  }));
}

module.exports = { route, routeOrder, routeImagem, routeAudio, closedMessage };
