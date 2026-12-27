const tools = require('./tools');
const leitor = require('./leitor');
const cardapio = require('../services/cardapio');
const modifiers = require('../services/modifiers');
const delivery = require('../services/delivery');
const schedule = require('../services/schedule');
const session = require('../bot/session');
const notify = require('../bot/notify');
const { t, prazoPedido } = require('../i18n');
const log = require('../log');
const entrada = require('../entrada');

/**
 * Fluxo guiado — Fase 2 do plano "Fluxo guiado da IA" (doc de 17/09).
 *
 *   mensagem → IA leitora (JSON) → validador (regras do dono) → carrinho
 *            → próxima pergunta do sistema → resposta com texto fixo
 *
 * O modelo não escreve nada que o cliente leia e não mexe no carrinho: ele
 * preenche um formulário (`ai/leitor.js`), e este módulo decide. As regras
 * (R1…R13 do doc) moram aqui, uma vez cada, em vez de espalhadas em travas
 * contra ferramentas.
 *
 * Liga com FLUXO_GUIADO=on. Desligado, nada muda: o agente de sempre conduz.
 * Qualquer falha da leitura (provedor fora, teto de gasto, JSON quebrado)
 * devolve false, e quem chamou cai no agente antigo — a rede continua armada.
 */

function ligado() {
  return String(process.env.FLUXO_GUIADO || 'off').toLowerCase() === 'on';
}

const LANCHES = ['sanduiches', 'hotdogs', 'massas'];

// Palavra da família sem o nome do produto: "2 hot dog" não diz qual dos seis.
const FAMILIAS = [
  { categoria: 'hotdogs', palavras: /\b(?:hot ?dogs?|hots?|cachorros? quentes?|dogao)\b/ },
  { categoria: 'bebidas', palavras: /\b(?:refri|refris|refrigerantes?|latas?|bebidas?|sodas?)\b/ },
  { categoria: 'sanduiches', palavras: /\b(?:lanches?|hamburguers?|hamburger|sanduiches?|burgers?)\b/ },
  { categoria: 'massas', palavras: /\b(?:macarrao|macarroes|massas?|espaguete|noodles?|pasta)\b/ },
  // Categoria criada no painel (dono, 07/11): o código sai do nome que o dono
  // deu ("Sobremesas", "Sobremesa", "Doces"), então ela é achada pelo nome.
  // "sobremessa" com ss também: é como a categoria ficou no painel (07/11) e
  // como muito cliente escreve.
  { categoria: 'sobremesas', nomeDaCategoria: /sobreme+s+a|doce/,
    palavras: /\b(?:sobreme+s+as?|doces?|docinhos?)\b/ },
];

const norm = (texto) => tools.normalizarComparacao(texto);

// O que faz de um ingrediente solto um acréscimo: "com ovo", "bacon extra",
// "coloca banana", "mais calabresa", "add bife".
// Escrito no celular, com pressa: "adciona", "adicone", "acresenta" (dono,
// 20/09 — "Adciona bife" foi descartado calado).
const PEDE_ACRESCIMO = /\b(?:add|com|c|acrescent\w*|acresent\w*|acrescim\w*|adicion\w*|adcion\w*|adicon\w*|coloc\w*|poe|bota|extra|mais)\b/;

// "junto" / "à parte" — a resposta da pergunta de preparo do adicional.
const DIZ_JUNTO = /\b(?:junto|no lanche|dentro|em cima|no pao)\b/;
const DIZ_A_PARTE = /\b(?:a\s*parte|aparte|separad\w*|avuls\w*|fora|na\s*caixinha)\b/;

function estado(sess) {
  if (!sess.guiado) sess.guiado = { ultimaPergunta: null, pendente: null, ultimaFala: null };
  return sess.guiado;
}

function produtoDaLinha(line) {
  return line.productId || String(line.id || '').split(':')[0];
}

function ehLanche(item) {
  return LANCHES.includes(item?.category?.id);
}

function nome(item, lang) {
  return cardapio.nome(item, lang);
}

/**
 * O produto está na fala? (R4)
 *
 * Na mensagem, não necessariamente no trecho: em "3 x tudo, 2 sem tomate e 1
 * com banana" o trecho de cada variação é "2 sem tomate" — o nome veio antes.
 * O que não pode é o produto não aparecer em lugar nenhum do que ele escreveu.
 */
function citado(item, trecho, texto) {
  const nomes = tools.nomesDoItem(item);
  return tools.nomeCitado(nomes, trecho || '') || tools.nomeCitado(nomes, texto) ||
    // Plural: "2 fantas" é Fanta Laranja (14/11). Só depois do caminho de sempre.
    tools.nomeCitado(nomes, semPlural(trecho)) || tools.nomeCitado(nomes, semPlural(texto));
}

/** "duas fantas" → "duas fanta": tira o "s" final de palavras com 5+ letras. */
function semPlural(texto) {
  return norm(texto || '').split(/\s+/).map((p) => (p.length >= 5 && p.endsWith('s') ? p.slice(0, -1) : p)).join(' ');
}

/**
 * O trecho cita pelo nome um produto do cardápio que está esgotado (14/11:
 * "duas cocas" com a Coca em falta virou Guaraná na leitora e o cliente ouviu
 * "Não entendi"). Só nome exato ou apelido, sem a tolerância a erro.
 */
function esgotadoCitado(trecho) {
  const fala = ` ${semPlural(trecho)} `;
  return cardapio.allItems().find((i) => !cardapio.disponivel(i) &&
    tools.nomesDoItem(i).filter(Boolean).some((n) => {
      const nome = norm(n).replace(/[-_]+/g, ' ').trim();
      return nome.length >= 4 && fala.includes(` ${nome} `);
    })) || null;
}

// ------------------------------------------------ nome exato do produto

/** Janelas de 1 a 5 palavras da fala, sem espaço: "x egg bacon" → "xeggbacon". */
function janelas(texto) {
  const palavras = norm(texto).replace(/[-_]+/g, ' ').split(/\s+/).filter(Boolean);
  const todas = new Set();
  for (let i = 0; i < palavras.length; i++) {
    for (let n = 1; n <= 5 && i + n <= palavras.length; n++) todas.add(palavras.slice(i, i + n).join(''));
  }
  return todas;
}

function nomesCompactos(item) {
  return tools.nomesDoItem(item).filter(Boolean).map((n) => norm(n).replace(/[-_\s]+/g, ''))
    .filter((n) => n.length >= 3);
}

function distancia(a, b) {
  const linha = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let anterior = linha[0];
    linha[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const guardado = linha[j];
      linha[j] = Math.min(linha[j] + 1, linha[j - 1] + 1, anterior + (a[i - 1] === b[j - 1] ? 0 : 1));
      anterior = guardado;
    }
  }
  return linha[b.length];
}

/**
 * Das opções de uma ambiguidade, as que o cliente escreveu (com erro de
 * digitação). "Hamburguer" é Hamburger (1 letra) e não Hamburgão (3): no teste
 * de 18/09 o bot perguntou "Hamburger ou Hamburgão?" três vezes seguidas.
 * Devolve só a opção clara, ou as que empatam de perto, ou todas.
 */
function opcoesPeloNome(trecho, opcoes) {
  const palavras = norm(trecho || '').replace(/[-_]+/g, ' ').split(/\s+/).filter(Boolean);
  const pedacos = [];
  for (let i = 0; i < palavras.length; i++) {
    for (let n = 1; n <= 4 && i + n <= palavras.length; n++) pedacos.push(palavras.slice(i, i + n).join(''));
  }
  if (!pedacos.length) return opcoes;
  const notas = opcoes.map((id) => {
    const item = cardapio.itemById(id);
    const nomes = item ? nomesCompactos(item) : [];
    let melhor = Infinity;
    for (const nomeC of nomes) for (const p of pedacos) melhor = Math.min(melhor, distancia(nomeC, p));
    return { id, d: melhor };
  }).sort((a, b) => a.d - b.d);
  const [primeira, segunda] = notas;
  if (!primeira || primeira.d > 2) return opcoes;
  if (!segunda || segunda.d >= primeira.d + 2) return [primeira.id];
  return notas.filter((n) => n.d <= primeira.d + 1).map((n) => n.id);
}

/**
 * O produto cujo nome INTEIRO está no texto, preferindo o nome mais longo.
 *
 * O cardápio tem pares quase iguais — Egg Bacon ($16) e X Egg Bacon ($18),
 * Egg Burger e X Egg Burger, X bacon e Bacon Burger. No teste de 18/09 a
 * leitora trocou "x egg bacon" por Egg Bacon e depois por X Egg Burger; o
 * casamento solto de nomes aceitou os dois. Aqui "x egg bacon" casa por
 * inteiro com X Egg Bacon (9 letras) e só em parte com Egg Bacon (8): ganha o
 * mais longo. Promoção repete o nome do lanche e fica de fora.
 */
/** Os produtos foram citados por um mesmo nome que todos têm (apelido igual). */
function apelidoCompartilhado(itens, texto) {
  const js = janelas(texto);
  const citados = itens.map((i) => new Set(nomesCompactos(i).filter((n) => js.has(n))));
  return [...citados[0]].some((n) => citados.every((c) => c.has(n)));
}

/** O único dos itens com palavra própria do nome (4+ letras) na fala, ou null. */
function distintoPorPalavra(itens, texto) {
  const fala = new Set(norm(texto || '').replace(/[^a-z0-9]+/g, ' ').split(' ').filter(Boolean));
  const palavras = itens.map((i) => new Set(tools.nomesDoItem(i).filter(Boolean)
    .flatMap((n) => norm(n).replace(/[^a-z0-9]+/g, ' ').split(' ')).filter((p) => p.length >= 4)));
  const com = itens.filter((_, k) => [...palavras[k]].some((p) => fala.has(p) && palavras.every((o, j) => j === k || !o.has(p))));
  return com.length === 1 ? com[0] : null;
}

function produtosExatos(texto) {
  const js = janelas(texto);
  let melhores = [];
  let tamanho = 0;
  for (const item of cardapio.allItems()) {
    // Ingrediente não disputa com produto: "1 com banana" não é o adicional Banana.
    if (item.baseItemId || !cardapio.disponivel(item) || item.category?.id === 'adicionais') continue;
    const len = Math.max(0, ...nomesCompactos(item).filter((n) => js.has(n)).map((n) => n.length));
    if (!len) continue;
    if (len > tamanho) { melhores = [item]; tamanho = len; } else if (len === tamanho) melhores.push(item);
  }
  return melhores;
}

/**
 * Produto desligado no painel citado pelo nome inteiro (dono, 19/09: "Quero
 * um hot plain" com o Hot plain desligado virou "Qual você quer? X Burger,
 * Hamburgão..." — a leitora não conhece o que está fora do cardápio e chuta).
 * Por linha: ganha o nome mais longo entre TODOS os produtos; se o vencedor
 * está desligado, a linha pede um produto sem estoque.
 */
/**
 * O mesmo acréscimo mais de uma vez no lanche ("2 acréscimos de banana", 21/11,
 * 18573334874). O carrinho guarda cada acréscimo uma vez só, e o segundo sumia
 * calado ("Já está anotado"). Aqui só se detecta para avisar; o carrinho não
 * muda. Precisa de sinal de quantidade colado no acréscimo — "2 bacon burger"
 * é produto, não acréscimo.
 */
const ESCAPAR = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function acrescimosRepetidos(texto) {
  const fala = norm(texto || '').replace(/[-_]+/g, ' ');
  const N = '(?:2|3|4|dois|duas|tres)';
  const achados = [];
  for (const id of modifiers.acrescentaveis()) {
    const nomes = [...new Set([id.replace(/_/g, ' '), ...['pt', 'en', 'es'].map((l) => modifiers.nomeDe(id, l))]
      .map((n) => norm(n || '').replace(/[-_]+/g, ' ').trim()).filter((n) => n.length >= 3))];
    const repetido = nomes.some((nome) => {
      const n = `${ESCAPAR(nome)}s?`;
      return new RegExp(`\\b${N}\\s+(?:vezes\\s+)?(?:o\\s+|a\\s+)?(?:acrescimos?|adicionais|adicional|extras?)\\s+(?:de\\s+|da\\s+|do\\s+)?${n}\\b`).test(fala) ||
        new RegExp(`\\b${N}\\s+vezes\\s+(?:de\\s+)?${n}\\b`).test(fala) ||
        new RegExp(`\\bcom\\s+${N}\\s+${n}\\b`).test(fala) ||
        new RegExp(`\\b${n}\\s+(?:dupl[oa]|em dobro)\\b`).test(fala) ||
        new RegExp(`\\b(?:dobro|duplo|dupla)\\s+de\\s+${n}\\b`).test(fala);
    });
    if (repetido) achados.push(id);
  }
  return achados;
}

function semEstoqueCitados(texto) {
  const achados = [];
  for (const linha of String(texto || '').split(/\n+/).filter((l) => l.trim())) {
    // Plural também: "2 pudins" casa com o apelido "pudin" (dono, 22/11).
    const js = new Set([...janelas(linha), ...janelas(semPlural(linha))]);
    let melhores = [];
    let tamanho = 0;
    for (const item of cardapio.allItems()) {
      if (item.baseItemId || item.category?.id === 'adicionais') continue;
      const len = Math.max(0, ...nomesCompactos(item).filter((n) => js.has(n)).map((n) => n.length));
      if (!len) continue;
      if (len > tamanho) { melhores = [item]; tamanho = len; } else if (len === tamanho) melhores.push(item);
    }
    if (melhores.length && melhores.every((i) => !cardapio.disponivel(i))) {
      for (const item of melhores) achados.push({ item, linha: norm(linha) });
    } else {
      // "2 x tudo e 2 pudim" (22/11): o X Tudo, à venda e do mesmo tamanho,
      // escondia o Pudim fora de venda. Conta também o produto fora de venda
      // citado na linha cujo nome não é pedaço de um produto à venda citado.
      const citados = cardapio.allItems().filter((i) => !i.baseItemId && i.category?.id !== 'adicionais')
        .map((i) => ({ i, nomes: nomesCompactos(i).filter((n) => js.has(n)) })).filter((c) => c.nomes.length);
      const aVenda = citados.filter((c) => cardapio.disponivel(c.i)).flatMap((c) => c.nomes);
      for (const c of citados) {
        if (cardapio.disponivel(c.i)) continue;
        if (c.nomes.some((n) => !aVenda.some((v) => v !== n && v.includes(n)) && !aVenda.includes(n))) {
          achados.push({ item: c.i, linha: norm(linha) });
        }
      }
    }
  }
  return achados;
}

function avisoSemEstoque(plano, item, lang) {
  plano.semEstoque = plano.semEstoque || new Set();
  if (plano.semEstoque.has(item.id)) return;
  plano.semEstoque.add(item.id);
  // Promoção fora do dia tem a mensagem própria.
  const promo = require('../services/promotions');
  plano.avisos.push(promo.itemDaPromocao(item) && !promo.itemLiberado(item)
    ? cardapio.mensagemIndisponivel(item, lang)
    : t(lang, 'guiado_sem_estoque', { produto: nome(item, lang) }));
}

/** "Temos: Guaraná, Fanta." — o que há na categoria do item em falta, uma vez por categoria. */
function avisoTemosTambem(plano, item, lang) {
  const categoria = item.category?.id;
  if (!categoria || plano.temosTambem?.has(categoria)) return;
  const outros = cardapio.itensDisponiveis(item.category).map((i) => nome(i, lang));
  if (!outros.length) return;
  plano.temosTambem = plano.temosTambem || new Set();
  plano.temosTambem.add(categoria);
  plano.avisos.push(t(lang, 'guiado_temos_tambem', { lista: outros.join(', ') }));
}

/** Linhas do carrinho que a fala aponta: "egg bacon" aponta a linha do X Egg Bacon também. */
function linhasApontadas(sess, texto) {
  const citados = produtosExatos(texto).flatMap((i) => nomesCompactos(i));
  if (!citados.length) return [];
  return (sess.cart || []).filter((l) => {
    const item = cardapio.itemById(produtoDaLinha(l));
    return item && nomesCompactos(item).some((n) => citados.some((c) => n === c || n.includes(c)));
  });
}

/**
 * O id que a leitora mandou, ou o produto real que ele quis dizer. Ela às
 * vezes inventa um id no padrão dos vizinhos — "x_egg_bacon" quando o real é
 * "xeggbacon" (teste de 18/09). Sem sublinhado e sem espaço, os dois batem.
 */
function produtoPeloId(id) {
  const direto = cardapio.itemById(id);
  if (direto) return direto;
  const compacto = norm(id).replace(/[-_\s]+/g, '');
  const achados = cardapio.allItems().filter((i) => !i.baseItemId && nomesCompactos(i).includes(compacto));
  return achados.length === 1 ? achados[0] : null;
}

/** "3 x tudo", "3 xtudo": o número escrito logo antes do nome do produto. */
function totalEscrito(texto, item) {
  if (!item) return null;
  const palavras = norm(texto).replace(/[-_]+/g, ' ').split(/\s+/).filter(Boolean);
  const nomes = new Set(nomesCompactos(item));
  for (let i = 1; i < palavras.length; i++) {
    for (let n = 1; n <= 5 && i + n <= palavras.length; n++) {
      if (!nomes.has(palavras.slice(i, i + n).join(''))) continue;
      const antes = palavras[i - 1] === 'x' && i >= 2 ? palavras[i - 2] : palavras[i - 1];
      const numero = Number(antes);
      if (Number.isInteger(numero) && numero > 0 && numero <= 50) return numero;
    }
  }
  return null;
}

/** "2 xegg burguer 1 sem maionese" → 1: o número logo antes do "sem"/"com". */
const EXTENSO = { um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5 };
function quantosComObservacao(trecho) {
  const m = norm(trecho || '').match(/\b(\d+|um|uma|dois|duas|tres|quatro|cinco)\s+(?:(?:deles|delas|dele|dela)\s+)?(?:sem|com)\b/);
  if (!m) return null;
  const n = EXTENSO[m[1]] || Number(m[1]);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * "Apenas 1 é sem maionese", "só um sem cebola", "1 x tudo sem maionese e o
 * outro normal": quantas unidades de uma linha a fala separa. Só com a
 * palavra que diz parte (apenas, só, outro, normal...) — "1 x tudo sem
 * maionese" sozinho é pedido novo.
 */
const DIZ_PARTE = /\b(?:apenas|so|somente|soh|outro|outra|outros|outras|resto|demais|normal|normais)\b/;
function parteDaLinha(texto) {
  const n = norm(texto || '');
  if (!DIZ_PARTE.test(n)) return null;
  const m = n.match(/\b(\d+|um|uma|dois|duas|tres)\b(?:\s+\S+){0,3}?\s+(?:e\s+|eh\s+|fica\s+|vai\s+)?(?:sem|com)\b/);
  if (!m) return null;
  const k = EXTENSO[m[1]] || Number(m[1]);
  return Number.isInteger(k) && k > 0 ? k : null;
}

const NUMERO = /\b(?:\d+|um|uma|dois|duas|tres|quatro|cinco|seis)\b/;

// "São 2 xegg bacon", "na verdade é 1": corrige a quantidade do que já está no
// carrinho, não pede mais (teste de 18/09).
const QUANTIDADE_FINAL = /^(?:nao |ja )?(?:sao|e|eh|seria|seriam|na verdade(?: sao| e)?|quero so|so)\b/;

function familiaDe(trecho) {
  const n = norm(trecho);
  return FAMILIAS.find((f) => f.palavras.test(n)) || null;
}

/**
 * Rede de segurança: linha do texto que cita produto (pelo nome ou pela
 * família) e não virou nada na leitura. Teste de 18/09: "Ola / Quero um
 * macarrao / Xtudao sem tomate e sem maionese" — a leitora leu só o X Tudão e
 * o macarrão sumiu em silêncio. Família de uma opção só entra direto; de
 * várias, vira pergunta.
 */
const NAO_E_PEDIDO = /\?|\b(?:tira|tirar|remove|cancela|nao quero|sem\s+o|tem\b|voces tem|quanto)\b/;
// "Vc vender Burger hoje" (21/11, 18572103133) é pergunta, não pedido: a rede
// de esquecidos punha 1 Hamburger no carrinho. Com "quero/manda" junto, é pedido.
const PERGUNTA_SE_VENDE = /\b(?:vende|vendem|vender|vendes|venden|sell|sells|selling)\b/;
const MAS_QUER_PEDIR = /\b(?:quero|queria|vou querer|manda|me ve|me da|gostaria|anota|pode mandar|i want|i d like|quiero)\b/;
function ehPerguntaSeVende(texto) {
  const n = norm(texto || '');
  return PERGUNTA_SE_VENDE.test(n) && !MAS_QUER_PEDIR.test(n);
}

// "Posso pergunta alguma coisa" (21/11): só o pedido para perguntar, sem a
// pergunta. Ia para a equipe.
const PEDE_PRA_PERGUNTAR = /\b(?:posso|pode|podia|poderia|da pra|da para|queria|quero|gostaria de)\s+(?:te\s+|lhe\s+|vos\s+|so\s+)?(?:fazer\s+(?:uma\s+)?|tirar\s+(?:uma\s+)?)?(?:perguntar|pergunta|pergunto|duvida)\b|\b(?:tenho|tem|so)\s+uma\s+(?:pergunta|duvida)\b|\bcan i ask\b|\bpuedo preguntar\b/;
function ehPedidoDePergunta(texto) {
  const n = norm(texto || '');
  return n.length <= 60 && PEDE_PRA_PERGUNTAR.test(n);
}

function esquecidosPelaLeitora(leitura, texto, sess) {
  // Trecho de item cobre a linha quando é a linha inteira (ou mais), ou quando
  // é parte dela e o item é o produto que a linha cita. "egg bacon" (item Egg
  // Bacon) dentro de "quero xegg bacon" não cobre o X Egg Bacon.
  // O item também vale pelo produto que o trecho dele cita por nome inteiro:
  // é o que `validar` vai usar ("Nome inteiro vence"). Sem isso, "um eggbacon
  // com banana" lido como X Egg Bacon parecia esquecer o Egg Bacon, e o
  // pedido saía com dois (13/11, 17815021733).
  const corrigidoPeloNome = (i) => {
    const exatos = produtosExatos(i.trecho || '');
    return exatos.length === 1 ? exatos[0].id : null;
  };
  const lidos = [
    ...leitura.itens.map((i) => ({ trecho: norm(i.trecho || ''),
      ids: [produtoPeloId(i.produto)?.id, corrigidoPeloNome(i)].filter(Boolean) })),
    ...leitura.ambiguos.map((a) => ({ trecho: norm(a.trecho || ''), ids: a.opcoes })),
  ].filter((l) => l.trecho);
  // Correção cobre a linha só quando mexe no produto que a linha cita: em
  // "Nao e egg bacon / Quero xegg bacon" a correção tira o Egg Bacon, e o X
  // Egg Bacon da segunda linha ainda precisa entrar (prova de 18/09).
  const correcoes = leitura.correcoes.map((c) => ({
    trecho: norm(c.trecho || ''), produto: String(c.linha || '').split(':')[0],
  }));
  const produtosLidos = new Set([
    ...leitura.itens.map((i) => produtoPeloId(i.produto)?.id),
    ...leitura.itens.map(corrigidoPeloNome),
    ...leitura.ambiguos.flatMap((a) => a.opcoes),
  ].filter(Boolean));
  const achados = { itens: [], ambiguos: [] };
  for (const bruta of String(texto || '').split(/\n+/)) {
    const linha = norm(bruta).trim();
    if (!linha || NAO_E_PEDIDO.test(linha)) continue;
    if (ehPerguntaSeVende(linha)) continue;
    // "1 x bacon" de novo com o resumo na tela (12/12, 17814993946) é repetir o
    // pedido, não pedir mais um: virava 2. Para somar, "mais 1 x bacon".
    if ((sess?.state === 'CONFIRM' || sess?.escolhaItensConcluida) && !/\b(?:mais|outro|outra|adiciona|acrescenta|tambem|\+)\b/.test(linha)) {
      const exatosLinha = produtosExatos(linha);
      const noCarrinho = new Set((sess?.cart || []).map(produtoDaLinha));
      if (exatosLinha.length && exatosLinha.every((p) => noCarrinho.has(p.id))) {
        log.info({ evt: 'guiado', motivo: 'repetiu_item_no_resumo', linha }, 'item repetido no resumo: não soma');
        continue;
      }
    }
    const exatos = produtosExatos(linha);
    const familia = familiaDe(linha);
    const opcoes = exatos.length ? exatos.map((i) => i.id) : familia ? opcoesDaFamilia(familia.categoria) : [];
    if (lidos.some((l) => l.trecho.includes(linha) ||
      (linha.includes(l.trecho) && (!opcoes.length || l.ids.some((id) => opcoes.includes(id)))))) continue;
    if (!opcoes.length || opcoes.some((id) => produtosLidos.has(id))) continue;
    // ...e só se o produto está no carrinho: "quantidade X Egg Bacon" sem X
    // Egg Bacon no carrinho não mexe em nada, e o pedido da linha se perderia.
    const noCarrinho = new Set((sess?.cart || []).map(produtoDaLinha));
    if (correcoes.some((c) => c.trecho && (c.trecho.includes(linha) || linha.includes(c.trecho)) &&
      (!cardapio.itemById(c.produto) || (opcoes.includes(c.produto) && noCarrinho.has(c.produto))))) continue;

    const numero = linha.match(/\b(\d+|um|uma|dois|duas|tres)\b/);
    const qtd = numero ? (EXTENSO[numero[1]] || Number(numero[1])) : null;
    log.warn({ evt: 'guiado', motivo: 'esquecido_pela_leitora', linha, opcoes }, 'linha com produto que a leitora não leu');
    if (opcoes.length === 1) {
      achados.itens.push({ produto: opcoes[0], qtd, sem: [], com: [], salsicha: null, ponto_bife: null, ponto_bacon: null,
        maionese_a_parte: false, trecho: bruta.trim() });
    } else {
      achados.ambiguos.push({ trecho: bruta.trim(), qtd, opcoes });
    }
  }
  return achados;
}

function opcoesDaFamilia(categoria) {
  const familia = FAMILIAS.find((f) => f.categoria === categoria);
  const cat = cardapio.categoriaById(categoria) || (familia?.nomeDaCategoria
    ? cardapio.categorias().find((c) => familia.nomeDaCategoria.test(norm(`${c.id} ${c.name?.pt || ''}`)))
    : null);
  return cardapio.itensDisponiveis(cat).map((i) => i.id);
}

// ------------------------------------------------------------- validação

/**
 * Transforma a leitura em um plano: o que entra, o que muda, o que perguntar.
 * Nada aqui toca no carrinho — só decide.
 */
/**
 * Lanche que veio do catálogo, citado de novo, é detalhe dele — não outro
 * (regra do dono, 19/09, #182: "Xtudao com acréscimo de banana e sem alface
 * e tomate" depois do X Tudão do catálogo virou um 2º X Tudão). Só soma com
 * "mais 1", "outro" ou "+1", ou quantidade maior que a do catálogo.
 *
 * Mexe em `leitura.itens` (tira o que é detalhe), `leitura.correcoes` (o
 * detalhe vira alteração da linha) e `plano.correcoes` (parte da linha sai).
 *
 * Cada linha da mensagem gasta unidades do lanche do catálogo. Acabadas, a
 * linha seguinte é lanche novo, com o detalhe dela (Daniela, 30/09: 1 X Tudo
 * do catálogo, depois "1 x tudo sem alface e tomate / 1 x tudo sem ovo" — o
 * segundo era outro lanche, e sumia sem aviso).
 */
function regraDoCatalogo(sess, leitura, plano, texto) {
  if (leitura.refazer_lista) return;
  const usadas = new Map();
  leitura.itens = leitura.itens.filter((bruto) => {
    const id = produtoPeloId(bruto.produto)?.id;
    const linhas = (sess.cart || []).filter((l) => produtoDaLinha(l) === id);
    if (!id || linhas.length !== 1 || !linhas[0].doCatalogo) return true;
    const linha = linhas[0];
    const restam = linha.qty - (usadas.get(linha.id) || 0);
    if (restam <= 0) {
      log.info({ evt: 'guiado', motivo: 'catalogo_ja_detalhado', produto: id }, 'lanche do catálogo já detalhado nesta mensagem: linha é lanche novo');
      return true;
    }
    if (PEDE_OUTRO.test(norm(bruto.trecho || texto)) || (bruto.qtd && bruto.qtd > restam)) return true;
    const muda = (bruto.sem || []).length || (bruto.com || []).length || bruto.ponto_bife ||
      bruto.ponto_bacon || bruto.maionese_a_parte;
    if (bruto.qtd && bruto.qtd < restam) {
      // "1 xtudao sem tomate" com 2 do catálogo: 1 sai da linha e vai com o detalhe.
      if (!muda) return false;
      usadas.set(linha.id, (usadas.get(linha.id) || 0) + bruto.qtd);
      plano.correcoes.push({ acao: 'quantidade', linha, qtd: linha.qty - (usadas.get(linha.id) || 0), sem: [], com: [], trecho: bruto.trecho });
      log.info({ evt: 'guiado', motivo: 'detalhe_do_catalogo', produto: id, parte: bruto.qtd }, 'parte do lanche do catálogo com detalhe');
      return true;
    }
    usadas.set(linha.id, linha.qty);
    if (muda) {
      leitura.correcoes.push({
        acao: 'alterar', linha: linha.id, qtd: null, sem: bruto.sem || [], com: bruto.com || [],
        ponto_bife: bruto.ponto_bife || null, ponto_bacon: bruto.ponto_bacon || null,
        ...(bruto.maionese_a_parte ? { maionese_a_parte: true } : {}),
        trecho: bruto.trecho || texto,
      });
    }
    log.info({ evt: 'guiado', motivo: 'detalhe_do_catalogo', produto: id }, 'lanche do catálogo citado de novo: detalhe, não item novo');
    return false;
  });
}

/**
 * "Um sem tomate, sem milho e sem batata" com 2 X Egg Burger numa linha só:
 * só UM muda (pedido #367, 03/10 — a alteração ia para os dois). A leitora
 * manda a alteração sem quantidade; o número do trecho decide. Separa K
 * unidades da linha, com a alteração, e o resto fica como estava.
 *
 * Só age quando a alteração muda algo, o trecho diz uma quantidade menor que
 * a da linha e a linha tem mais de uma unidade. Devolve true se separou.
 */
function separarParteDaLinha(plano, c, linha, muda, texto) {
  if (c.acao !== 'alterar' || !muda || !(linha.qty > 1)) return false;
  const k = c.qtdParte || quantosComObservacao(c.trecho || '');
  if (!k || k >= linha.qty) return false;

  const item = cardapio.itemById(produtoDaLinha(linha));
  if (!item) return false;
  const lang = 'pt';
  const removiveis = new Set(modifiers.removiveis(item, lang).map((i) => i.id));
  const acrescentaveis = new Set(modifiers.adicionais(item, lang).map((i) => i.id));
  const remover = [...new Set([...(linha.removed || []), ...(c.sem || []).filter((id) => removiveis.has(id))])];
  const acrescentar = [...new Set([...(linha.added || []), ...(c.com || []).filter((id) => acrescentaveis.has(id))])];
  const pontoBife = c.ponto_bife || linha.pontoBife;
  const pontoBacon = c.ponto_bacon || linha.pontoBacon;

  plano.correcoes.push({ acao: 'quantidade', linha, qtd: linha.qty - k, sem: [], com: [], trecho: c.trecho });
  plano.itens.push({
    trecho: c.trecho || texto, citaProduto: true, qtdDita: true,
    item_id: item.id, quantidade: k, remover, acrescentar,
    ...(pontoBife ? { ponto_bife: pontoBife } : {}),
    ...(pontoBacon ? { ponto_bacon: pontoBacon } : {}),
    ...(c.maionese_a_parte || linha.maioneseAParte ? { maionese_a_parte: true } : {}),
  });
  log.info({ evt: 'guiado', motivo: 'alteracao_em_parte', linha: linha.id, separados: k }, 'alteração só em parte da linha');
  return true;
}

/**
 * Refrigerante só em lata (dono, 03/10: "uma coca 2 litros" entrou como a
 * lata, certo, mas o cliente não ficou sabendo). Só avisa: o que a leitora
 * leu continua entrando como sempre.
 */
const TAMANHO_SEM_LATA = /\b(?:2|dois|1|um|1[.,]5|600)\s*(?:l|lt|lts|litros?|ml)\b|\blitr(?:o|os|ao|aozinho)\b|\bks\b|\bgarraf(?:a|as|inha|inhas)\b|\bpet\b/;
const FALA_REFRIGERANTE = /\b(?:coca|cocas|coca\s*cola|guarana|fanta|sprite|pepsi|refri|refris|refrigerantes?|soda)\b/;

function avisoSoLata(plano, leitura, texto, lang, sess = null) {
  const fala = norm(texto || '');
  if (!TAMANHO_SEM_LATA.test(fala)) return;
  // "Um refri 2 litros" → só lata; logo depois "2 litros ?" já não cita a
  // bebida, mas é o mesmo assunto (05/12): vale o aviso dado há pouco.
  const avisouHaPouco = sess?.ultimoAvisoSoLata && Date.now() - sess.ultimoAvisoSoLata < 10 * 60 * 1000;
  const pediuBebida = FALA_REFRIGERANTE.test(fala) || avisouHaPouco ||
    (leitura.itens || []).some((i) => produtoPeloId(i.produto)?.category?.id === 'bebidas');
  if (!pediuBebida) return;
  plano.avisos.push(t(lang, 'guiado_so_lata'));
  plano.soLata = true;
  if (sess) sess.ultimoAvisoSoLata = Date.now();
  log.info({ evt: 'guiado', motivo: 'refrigerante_so_lata' }, 'pediu refrigerante em outro tamanho: avisado que é só lata');
}

/** "Outro...", "o outro...", "a outra...", "o segundo..." no começo do trecho. */
const DIZ_O_OUTRO = /^(?:e\s+)?(?:o\s+|a\s+)?(?:outro|outra|segundo|segunda)\b/;

/**
 * A linha que "o outro" aponta, no produto que a leitora leu.
 *
 * Com duas ou mais linhas do produto: a menos alterada, se for uma só (no
 * #367, depois de "um sem tomate...", sobra o X Egg Burger sem mudança). Com
 * uma linha de 2 ou mais unidades: 1 unidade dela. Fora disso, null — e o
 * trecho segue o caminho de sempre.
 */
function linhaDoOutro(sess, produtoId) {
  const linhas = (sess.cart || []).filter((l) => produtoDaLinha(l) === produtoId);
  if (linhas.length === 1 && linhas[0].qty > 1) return { linha: linhas[0], parte: 1 };
  if (linhas.length < 2) return null;
  const mudancas = (l) => (l.removed || []).length + (l.added || []).length +
    (l.pontoBife ? 1 : 0) + (l.pontoBacon ? 1 : 0) + (l.maioneseAParte ? 1 : 0);
  const menor = Math.min(...linhas.map(mudancas));
  const candidatas = linhas.filter((l) => mudancas(l) === menor);
  if (candidatas.length !== 1) return null;
  return candidatas[0].qty > 1 ? { linha: candidatas[0], parte: 1 } : { linha: candidatas[0] };
}

/**
 * "Quero retirar 2 eggbacon" com Egg Bacon no carrinho é TIRAR do pedido, não
 * retirada no balcão (13/11, 17815021733: a leitora marcou retirada e a rede de
 * esquecidos somou mais 2). Vale só com produto do carrinho citado pelo nome
 * inteiro e sem "vou/pra/para/irei" antes do verbo — "vou retirar 2 x tudo"
 * continua sendo buscar no balcão. Vira correção da leitura, e o resto da
 * validação segue igual.
 */
const RETIRAR_DO_PEDIDO = /\b(?:retirar|retira|retire)\s+(?:(\d+|um|uma|dois|duas|tres|quatro|cinco)\s+)?(?:(?:o|a|os|as|do|da|dos|das)\s+)?(.+)$/;
const ANTES_DE_RETIRAR_BALCAO = /\b(?:vou|pra|para|irei|vamos|venho|passo|vai)\s+(?:\S+\s+)?(?:retirar|retira|retire)\b/;
function retirarDoPedido(sess, leitura, texto) {
  if (!(sess.cart || []).length) return;
  let mexeu = false;
  for (const bruta of String(texto || '').split(/\n+/)) {
    const linhaN = norm(bruta).trim();
    if (ANTES_DE_RETIRAR_BALCAO.test(linhaN)) continue;
    const m = linhaN.match(RETIRAR_DO_PEDIDO);
    if (!m) continue;
    const exatos = produtosExatos(m[2]);
    if (exatos.length !== 1) continue;
    const id = exatos[0].id;
    // Linhas do produto, as sem alteração primeiro (o que sobra é o pedido especial).
    const linhas = (sess.cart || []).filter((l) => produtoDaLinha(l) === id)
      .sort((a, b) => ((a.added || []).length + (a.removed || []).length) - ((b.added || []).length + (b.removed || []).length));
    if (!linhas.length) continue;
    let tirar = m[1] ? (EXTENSO[m[1]] || Number(m[1])) : linhas.reduce((s, l) => s + l.qty, 0);
    for (const l of linhas) {
      if (tirar <= 0) break;
      const sai = Math.min(tirar, l.qty);
      tirar -= sai;
      const fica = l.qty - sai;
      leitura.correcoes.push({ acao: fica ? 'quantidade' : 'tirar', linha: l.id, qtd: fica || null,
        sem: [], com: [], trecho: bruta.trim() });
    }
    // O que a leitora leu como item ou retirada nessa linha sai.
    const trechoN = linhaN;
    leitura.itens = leitura.itens.filter((i) => !(produtoPeloId(i.produto)?.id === id &&
      (trechoN.includes(norm(i.trecho || '')) || norm(i.trecho || '').includes(trechoN))));
    mexeu = true;
    log.info({ evt: 'guiado', motivo: 'retirar_do_pedido', produto: id, quantos: m[1] || 'todos' }, '"retirar" com produto do carrinho: tirar do pedido');
  }
  // Retirada no balcão só fica se outra parte da mensagem a pede.
  if (mexeu && leitura.entrega === 'retirada' &&
      !/\bretirada\b|\bbalcao\b|\bbuscar\b|\bpickup\b/.test(norm(texto)) && !ANTES_DE_RETIRAR_BALCAO.test(norm(texto))) {
    leitura.entrega = null;
  }
}

/**
 * "Somente um", "só quero 2", "apenas 3" com um lanche só no carrinho (dono,
 * 13/12; 12/12, 17814993946: ficou com 2 X Bacon querendo 1). A quantidade
 * daquela linha passa a ser a dita. Com mais de uma linha, não adivinha.
 */
const SOMENTE_QTD = /^(?:(?:eu\s+)?(?:so|somente|apenas|e so)(?:\s+(?:quero|queria|vou querer))?|(?:quero|queria|vou querer)\s+(?:so|somente|apenas))\s+(\d{1,2}|um|uma|dois|duas|tres|quatro|cinco|seis)(?:\s+(?:lanche|lanches|unidade|unidades|mesmo|por favor|pf|\S+))?$/;
function somenteQuantidade(sess, leitura, texto) {
  const linhas = sess.cart || [];
  if (linhas.length !== 1) return;
  const m = norm(texto || '').trim().match(SOMENTE_QTD);
  if (!m) return;
  // Um nome de produto no fim que não é o do carrinho: é outro pedido, não a quantidade.
  const cita = produtosExatos(texto || '');
  if (cita.length && !cita.some((p) => p.id === produtoDaLinha(linhas[0]))) return;
  const qtd = EXTENSO[m[1]] || Number(m[1]);
  if (!qtd || qtd === linhas[0].qty) return;
  leitura.correcoes = [{ acao: 'quantidade', linha: linhas[0].id, qtd, sem: [], com: [], trecho: String(texto).trim(), linhaCerta: true }];
  leitura.itens = [];
  log.info({ evt: 'guiado', motivo: 'somente_quantidade', qtd }, '"somente N": quantidade ajustada');
}

// "Salada" é alface e tomate (definição do dono). "x salada não" é o lanche, não
// o ingrediente; e "no salada" fica de fora: em português é "no X Salada".
const SALADA = ['alface', 'tomate'];
const SEM_SALADA = new RegExp(
  '\\b(?:sem|tira|tirar|tire|retira|retirar|retire|remove|remover|nao quero|nao coloca|nao poe|sin|without)\\s+' +
  '(?:(?:a|as|toda a|nada de|nenhuma|the|la)\\s+)?(?:saladas?|salad|ensalada)\\b' +
  '|\\b(?:no|hold the)\\s+salad\\b|(?<!\\b(?:x|egg)[\\s-])\\bsaladas?\\s+nao\\b');
const FICA = (id) => new RegExp('\\b(?:com|so|somente|deixa|deixe|mantem|menos|mas|with|con)\\s+(?:o\\s+|a\\s+)?' + id + '\\b');

/**
 * "Sem salada" tira alface E tomate. A leitora mandava só alface e o lanche
 * saía com tomate (23 a 26/12, 3 clientes). Vale só para o lanche cujo trecho
 * diz isso: em "1 xtudao sem salada 1 xtudao sem batata" o segundo não muda.
 */
function semSalada(leitura, texto) {
  const fala = norm(texto);
  if (!SEM_SALADA.test(fala)) return;
  const alvos = [
    ...leitura.itens.map((lido) => ({ lido, item: produtoPeloId(lido.produto) })),
    ...leitura.correcoes.filter((c) => c.acao === 'alterar')
      .map((lido) => ({ lido, item: cardapio.itemById(produtoDaLinha({ id: lido.linha })) })),
  ].filter(({ item }) => item && ehLanche(item));
  for (const { lido, item } of alvos) {
    const sem = lido.sem || [];
    // "2 x tudo e 1 hamburgao, todos sem salada": o trecho não traz a salada,
    // mas a leitora pôs alface sem o cliente ter falado em alface.
    const veioDaSalada = sem.some((id) => SALADA.includes(id) && !fala.includes(id));
    if (alvos.length > 1 && !SEM_SALADA.test(norm(lido.trecho || '')) && !veioDaSalada) continue;
    const trecho = alvos.length > 1 ? norm(lido.trecho || '') : fala;
    const leva = new Set(modifiers.removiveis(item, 'pt').map((i) => i.id));
    const tira = SALADA.filter((id) => leva.has(id) && !(lido.com || []).includes(id) && !FICA(id).test(trecho));
    if (!tira.length) continue;
    lido.sem = [...new Set([...sem.filter((id) => !SALADA.includes(id) || leva.has(id)), ...tira])];
    log.info({ evt: 'guiado', motivo: 'sem_salada', produto: item.id, leu: sem, sem: lido.sem }, '"sem salada": alface e tomate');
  }
}

function validar(sess, leitura, texto, { citada = '' } = {}) {
  const lang = sess.lang || 'pt';
  const plano = { itens: [], correcoes: [], avisos: [], ambiguos: [], alvos: [], preparos: [] };
  const pendente = estado(sess).pendente;
  avisoSoLata(plano, leitura, texto, lang, sess);
  retirarDoPedido(sess, leitura, texto);
  somenteQuantidade(sess, leitura, texto);
  semSalada(leitura, texto);
  // "Cobrar separado" / "Zelle cada um" (#1365, 10/12): anota e segue para a
  // equipe e a cozinha junto com o pedido. O pedido em si não muda.
  const obs = require('../services/observacao-pedido');
  if (obs.ehPagarSeparado(texto) && obs.anotarParaOPedido(sess, texto)) {
    plano.avisos.push(t(lang, 'observacao_anotada_pendente', { texto: String(texto).replace(/\s+/g, ' ').trim().slice(0, 300) }));
    log.info({ evt: 'observacao', motivo: 'pagar_separado' }, 'pagamento separado anotado para o pedido');
  }
  // "2 acréscimos de banana": o carrinho só guarda 1 de cada; avisa (21/11).
  for (const id of acrescimosRepetidos(texto)) {
    plano.avisos.push(t(lang, 'guiado_acrescimo_um_por_lanche', { ingrediente: modifiers.nomeDe(id, lang) }));
    log.info({ evt: 'guiado', motivo: 'acrescimo_repetido', ingrediente: id }, 'mesmo acréscimo pedido mais de uma vez');
  }
  // "Vcs vendem X Tudo?" é pergunta: o X Tudo não entra no carrinho (21/11).
  if (ehPerguntaSeVende(texto) && leitura.itens.length) {
    log.info({ evt: 'guiado', motivo: 'pergunta_se_vende', itens: leitura.itens.map((i) => i.produto) }, 'pergunta "vocês vendem" não vira item');
    leitura.itens = [];
  }

  // "Nao e egg bacon / Quero xegg bacon": numa prova a leitora tirou o Egg
  // Bacon e, na mesma leitura, pôs "2 Egg Bacon sem ovo, bacon". Item do mesmo
  // produto que a mensagem manda tirar, sem citá-lo pelo nome, é contradição.
  const tirarLido = leitura.correcoes.filter((c) => c.acao === 'tirar');
  const tirando = new Set(tirarLido.map((c) => produtoDaLinha({ id: c.linha })));
  const trechosTirar = tirarLido.map((c) => norm(c.trecho || '')).filter(Boolean);
  const linhasTexto = String(texto || '').split(/\n+/).map((l) => norm(l).trim()).filter(Boolean);
  leitura.itens = leitura.itens.filter((bruto) => {
    const id = produtoPeloId(bruto.produto)?.id;
    // O trecho é a própria linha do "não é"/"tira": ali nada é pedido. A
    // leitora pôs o X Egg Bacon (e "sem bacon") no trecho "Nao e egg bacon".
    const trechoItem = norm(bruto.trecho || '');
    if (trechoItem && trechosTirar.includes(trechoItem)) {
      log.warn({ evt: 'guiado', motivo: 'item_na_linha_do_tira', produto: bruto.produto, trecho: bruto.trecho },
        'item lido na linha de tirar descartado');
      return false;
    }
    if (!id || !tirando.has(id)) return true;
    // Fica se alguma linha que não é a do "tira" pede esse produto pelo nome.
    const trechoN = norm(bruto.trecho || '');
    const pede = linhasTexto.some((l) => (!trechoN || l.includes(trechoN) || trechoN.includes(l)) &&
      !trechosTirar.some((t) => t.includes(l) || l.includes(t)) &&
      produtosExatos(l).some((i) => i.id === id));
    if (pede) return true;
    log.warn({ evt: 'guiado', motivo: 'tira_e_poe_o_mesmo', produto: id, trecho: bruto.trecho }, 'item contraditório descartado');
    return false;
  });

  // Resposta a "Em qual lanche vai o bife?" (dono, 18/09: bife adicional com
  // mais de um lanche pergunta qual). O código resolve: o lanche citado recebe
  // o acréscimo; "nos dois"/"todos" recebem todos. A resposta não é pedido novo.
  if (pendente?.tipo === 'alvo' && pendente.ingrediente !== 'maionese_a_parte') {
    const lanchesNoCarrinho = (sess.cart || []).filter((l) => ehLanche(cardapio.itemById(produtoDaLinha(l))));
    const todos = /\b(?:nos dois|nas duas|os dois|as duas|ambos|ambas|todos|todas|em todos|em cada)\b/.test(norm(texto));
    const citadas = todos ? lanchesNoCarrinho : linhasApontadas(sess, texto).filter((l) => lanchesNoCarrinho.includes(l));
    const alvoProduto = new Set(citadas.map(produtoDaLinha));
    if (citadas.length && (todos || alvoProduto.size === 1)) {
      for (const linha of citadas) {
        plano.correcoes.push({ acao: 'alterar', linha, sem: [], com: [pendente.ingrediente], trecho: texto });
      }
      leitura.itens = leitura.itens.filter((i) => !alvoProduto.has(produtoPeloId(i.produto)?.id) || NUMERO.test(norm(i.trecho || '')));
      leitura.correcoes = [];
      estado(sess).pendente = null;
      log.info({ evt: 'guiado', motivo: 'resposta_do_alvo', ingrediente: pendente.ingrediente, linhas: citadas.length },
        'acréscimo posto no lanche respondido');
    }
  }

  if (!leitura.refazer_lista && !leitura.cancelar) {
    const esquecidos = esquecidosPelaLeitora(leitura, texto, sess);
    leitura.itens.push(...esquecidos.itens);
    leitura.ambiguos.push(...esquecidos.ambiguos);
  }

  // Resposta a "o bife vai junto ou à parte?" (regra do dono, 20/09: adicional
  // marcado como "pode ir à parte" no painel pergunta, como a salsicha já
  // fazia). Junto vira acréscimo no lanche; à parte vira item.
  if (pendente?.tipo === 'preparo') {
    const fala = norm(texto || '');
    const ing = pendente.ingrediente;
    if (DIZ_A_PARTE.test(fala)) {
      // Direto no plano: "A parte" não cita o produto, e a leitura exige que o
      // trecho cite — aqui quem sabe do que se fala é a pergunta pendente.
      plano.itens.push({ item_id: ing, quantidade: pendente.qtd || 1, remover: [], acrescentar: [],
        trecho: texto, citaProduto: true, qtdDita: true });
      estado(sess).pendente = null;
      log.info({ evt: 'guiado', motivo: 'preparo_adicional', ingrediente: ing, modo: 'a_parte' }, 'adicional à parte');
    } else if (DIZ_JUNTO.test(fala)) {
      plano.alvos.push({ ingrediente: ing, qtd: pendente.qtd, trecho: texto });
      estado(sess).pendente = null;
      log.info({ evt: 'guiado', motivo: 'preparo_adicional', ingrediente: ing, modo: 'junto' }, 'adicional junto no lanche');
    }
  }

  // Produto desligado citado pelo nome: avisa "sem estoque hoje" e descarta o
  // que a leitora chutou naquela linha (dúvida com o cardápio inteiro, ou um
  // produto parecido). Não entra no carrinho.
  const semEstoque = semEstoqueCitados(texto);
  if (semEstoque.length) {
    // Só o trecho que cita o produto desligado: "um xtudo e hot plain" numa
    // linha só não pode levar o X Tudo junto (teste do dono, 19/09).
    const desligados = new Set(semEstoque.map((s) => s.item.id));
    const naLinha = (trecho) => semEstoqueCitados(trecho || '').some((s) => desligados.has(s.item.id));
    for (const { item } of semEstoque) {
      avisoSemEstoque(plano, item, lang);
      // Bebida/sobremesa em falta: o que tem da mesma categoria (14/11, 22/11).
      if (['bebidas', 'sobremesas'].includes(item.category?.id)) avisoTemosTambem(plano, item, lang);
    }
    leitura.ambiguos = leitura.ambiguos.filter((a) => !naLinha(a.trecho));
    leitura.itens = leitura.itens.filter((i) => !naLinha(i.trecho) ||
      produtosExatos(i.trecho).some((p) => p.id === produtoPeloId(i.produto)?.id));
    log.info({ evt: 'guiado', motivo: 'sem_estoque', produtos: semEstoque.map((s) => s.item.id) }, 'produto desligado pedido');
  }

  regraDoCatalogo(sess, leitura, plano, texto);

  for (const a of leitura.ambiguos) {
    const opcoes = opcoesPeloNome(a.trecho || texto,
      a.opcoes.filter((id) => cardapio.disponivel(cardapio.itemById(id))));
    if (opcoes.length > 1) plano.ambiguos.push({ trecho: a.trecho, qtd: a.qtd, opcoes });
    else if (opcoes.length === 1) leitura.itens.push({ produto: opcoes[0], qtd: a.qtd, sem: [], com: [], trecho: a.trecho });
  }

  // "Salsicha a parte" sem citar lanche é a salsicha avulsa ($1), não
  // salsicha dentro do lanche que está no carrinho (teste de 18/09: a leitora
  // quis pôr no X Egg Burger).
  leitura.correcoes = leitura.correcoes.filter((c) => {
    const trechoC = norm(c.trecho || texto);
    if (!(c.com || []).includes('salsicha') || !/\ba\s*parte\b|\bseparad/.test(trechoC)) return true;
    if (produtosExatos(c.trecho || texto).length) return true;
    leitura.itens.push({ produto: 'salsicha', qtd: c.qtd || null, sem: [], com: [], trecho: c.trecho || texto });
    return false;
  });

  const lanchesLidos = leitura.itens.filter((i) => ehLanche(produtoPeloId(i.produto))).length;
  for (const bruto of leitura.itens) {
    let item = produtoPeloId(bruto.produto);
    const trecho = bruto.trecho || bruto.produto;

    // Nome inteiro vence: se o trecho cita outro produto por inteiro, é ele.
    const exatos = produtosExatos(trecho);
    if (exatos.length === 1 && exatos[0].id !== item?.id) {
      log.warn({ evt: 'guiado', motivo: 'produto_pelo_nome_exato', leu: bruto.produto, virou: exatos[0].id, trecho },
        'produto corrigido pelo nome exato da fala');
      item = exatos[0];
    } else if (exatos.length > 1 && !exatos.some((e) => e.id === item?.id)) {
      plano.ambiguos.push({ trecho, qtd: bruto.qtd, opcoes: exatos.map((e) => e.id) });
      continue;
    } else if (exatos.length > 1 && apelidoCompartilhado(exatos, trecho)) {
      // "brigadeiro" é apelido de dois produtos (dono, 22/11): a leitora
      // escolhia um sozinha. Uma palavra que só um deles tem ("maracuja")
      // decide; senão pergunta qual.
      const distinto = distintoPorPalavra(exatos, trecho);
      if (distinto) {
        item = distinto;
      } else {
        log.info({ evt: 'guiado', motivo: 'apelido_compartilhado', leu: item?.id, opcoes: exatos.map((e) => e.id) }, 'nome de mais de um produto: pergunta qual');
        plano.ambiguos.push({ trecho, qtd: bruto.qtd, opcoes: exatos.map((e) => e.id) });
        continue;
      }
    } else if (!exatos.length && item) {
      // "3 xtudo 1 sem cebola": o "1 sem cebola" não cita produto; é do único
      // produto que o texto cita pelo nome exato. A leitora pôs no X Tudão
      // ("xtudo" parece "xtudao"), prova de 18/09 com a DeepSeek.
      // A linha do texto onde está o trecho decide ("4 xtudo 3 sem maionese /
      // Xbacon ..." — o "3 sem maionese" é do X Tudo); sem linha, o texto todo.
      const trechoN = norm(trecho);
      const daLinha = String(texto || '').split(/\n+/).find((l) => trechoN && norm(l).includes(trechoN));
      const doTexto = produtosExatos(daLinha || texto);
      // Trecho que cita o produto lido, mesmo abreviado, não é especificação
      // sem nome (Daniela, 30/09: "dois X tudo e um X-Burg" — o X-Burg virou X Tudo).
      const citaOLido = tools.nomeCitado(tools.nomesDoItem(item), trecho);
      if (!citaOLido && doTexto.length === 1 && doTexto[0].id !== item.id && doTexto[0].category?.id === item.category?.id) {
        log.warn({ evt: 'guiado', motivo: 'especificacao_do_produto_citado', leu: item.id, virou: doTexto[0].id, trecho },
          'especificação sem nome ficou com o produto citado no texto');
        item = doTexto[0];
      }
    }


    // "Outro sem milho e sem tomate" depois de "um sem tomate...": é o outro
    // lanche que já está no carrinho, não pedido novo (pedido #367, 03/10).
    if (item && !exatos.length && !citado(item, bruto.trecho, texto) && DIZ_O_OUTRO.test(norm(trecho))) {
      const doOutro = linhaDoOutro(sess, item.id);
      if (doOutro) {
        leitura.correcoes.push({
          acao: 'alterar', linha: doOutro.linha.id, qtd: null, sem: bruto.sem || [], com: bruto.com || [],
          ponto_bife: bruto.ponto_bife || null, ponto_bacon: bruto.ponto_bacon || null,
          trecho, linhaCerta: true, ...(doOutro.parte ? { qtdParte: doOutro.parte } : {}),
        });
        log.info({ evt: 'guiado', motivo: 'o_outro', linha: doOutro.linha.id }, '"outro" é o outro lanche do carrinho');
        continue;
      }
    }

    if (!item || (!exatos.length && !citado(item, bruto.trecho, texto))) {
      // R4: produto que não está na fala não entra. Se a fala tem a família
      // ("hot dog"), pergunta qual; senão, avisa que não entendeu aquele trecho.
      const familia = familiaDe(trecho);
      const esgotado = esgotadoCitado(trecho);
      if (esgotado) {
        // Pediu pelo nome um item em falta: diz que acabou e o que tem (14/11).
        avisoSemEstoque(plano, esgotado, lang);
        avisoTemosTambem(plano, esgotado, lang);
        log.info({ evt: 'guiado', motivo: 'esgotado_citado', produto: esgotado.id, leu: bruto.produto, trecho }, 'item esgotado pedido pelo nome');
      } else if (familia) {
        plano.ambiguos.push({ trecho, qtd: bruto.qtd, opcoes: opcoesDaFamilia(familia.categoria) });
      } else {
        // Nada some em silêncio: o cliente fica sabendo o que não foi entendido.
        log.warn({ evt: 'guiado', motivo: 'produto_nao_citado', produto: bruto.produto, trecho }, 'item não entendido');
        plano.avisos.push(t(lang, item ? 'guiado_nao_entendi_trecho' : 'guiado_nao_temos', { trecho }));
      }
      continue;
    }
    if (!cardapio.disponivel(item)) {
      avisoSemEstoque(plano, item, lang);
      continue;
    }

    // A resposta a "Qual hot dog?" vem sem número: vale a quantidade perguntada.
    let qtd = bruto.qtd || 1;
    // Resposta citando "Qual você quer em "2 hot dog"?" depois de outra
    // pergunta (dono, 18/09): a quantidade vem da pergunta citada.
    const qtdCitada = norm(citada).match(/\bem\s+(\d+)\s/);
    if (!bruto.qtd && qtdCitada && ehLanche(item) && /\bqual\b/.test(norm(citada))) qtd = Number(qtdCitada[1]);
    if (!bruto.qtd && pendente?.tipo === 'qual' && pendente.opcoes.includes(item.id) && pendente.qtd) qtd = pendente.qtd;

    // R1: ingrediente não é produto — vira acréscimo no lanche. Mas só quando a
    // fala pede acréscimo: "3x bacon" com três X-Bacon no carrinho é o nome do
    // lanche repetido (Kiki, #154), e virou bacon extra nos três.
    // Adicional que PODE ir à parte (caixinha do painel): com lanche no
    // carrinho e sem o cliente dizer como quer, o bot pergunta em vez de
    // decidir sozinho. Salsicha tem fluxo próprio; sachê é sempre à parte.
    if (item.category?.id === 'adicionais' && cardapio.avulsoPermitido(item) &&
        !['salsicha', 'sache_maionese'].includes(item.id)) {
      const fala = norm(trecho || texto);
      const temLanche = (sess.cart || []).some((l) => ehLanche(cardapio.itemById(produtoDaLinha(l))));
      if (temLanche && !DIZ_A_PARTE.test(fala) && !DIZ_JUNTO.test(fala)) {
        plano.preparos.push({ ingrediente: item.id, qtd: bruto.qtd, trecho });
        continue;
      }
      if (temLanche && DIZ_JUNTO.test(fala)) {
        plano.alvos.push({ ingrediente: item.id, qtd: bruto.qtd, trecho });
        continue;
      }
    }

    if (item.category?.id === 'adicionais' && !cardapio.avulsoPermitido(item)) {
      if (PEDE_ACRESCIMO.test(norm(trecho))) plano.alvos.push({ ingrediente: item.id, qtd: bruto.qtd, trecho });
      else {
        // Nada some calado: antes o cliente só descobria no resumo.
        plano.avisos.push(t(lang, 'guiado_adicional_sem_lanche', { ingrediente: nome(item, lang) }));
        log.warn({ evt: 'guiado', motivo: 'ingrediente_sem_pedido_de_acrescimo', produto: item.id, trecho }, 'ingrediente solto ignorado');
      }
      continue;
    }

    const removiveis = new Set(modifiers.removiveis(item, lang).map((i) => i.id));
    const acrescentaveis = new Set(modifiers.adicionais(item, lang).map((i) => i.id));
    const sem = [];
    for (const id of bruto.sem) {
      if (removiveis.has(id)) sem.push(id);
      else if (!(id === 'maionese' && bruto.maionese_a_parte)) {
        // R5: só sai o que o lanche tem.
        plano.avisos.push(t(lang, 'guiado_nao_leva', { produto: nome(item, lang), ingrediente: modifiers.nomeDe(id, lang) }));
      }
    }
    // R13: maionese à parte sai de dentro (se o lanche leva) e vai separada, de graça.
    if (bruto.maionese_a_parte && removiveis.has('maionese') && !sem.includes('maionese')) sem.push('maionese');
    const com = [];
    // "Hamburguer com bife bem passado" fala do bife que já vem: não cobra bife
    // extra. E "com maionese à parte" não é maionese a mais dentro do lanche.
    const pedidosCom = tools.semBaconDoPonto(tools.semBifeDoPonto(bruto.com, texto), texto, item)
      .filter((id) => !(bruto.maionese_a_parte && ['maionese', 'sache_maionese'].includes(id)));
    for (const id of pedidosCom) {
      if (acrescentaveis.has(id)) com.push(id);
      else plano.avisos.push(t(lang, 'guiado_nao_acrescenta', { ingrediente: modifiers.nomeDe(id, lang) }));
    }

    const linhasDoProduto = (sess.cart || []).filter((l) => produtoDaLinha(l) === item.id);
    // "São 2 xegg bacon" com os 2 já em duas linhas (um com maionese à
    // parte): a quantidade final já bate, nada muda.
    const jaTem = linhasDoProduto.reduce((t, l) => t + Number(l.qty || 0), 0);
    if (bruto.qtd && linhasDoProduto.length > 1 && QUANTIDADE_FINAL.test(norm(trecho))) {
      if (jaTem !== bruto.qtd) {
        plano.avisos.push(t(lang, 'guiado_qual_item', { opcoes: linhasDoProduto.map((l) => l.name).join(' ou ') }));
      }
      continue;
    }
    if (bruto.qtd && linhasDoProduto.length === 1 && QUANTIDADE_FINAL.test(norm(trecho))) {
      plano.correcoes.push({ acao: 'quantidade', linha: linhasDoProduto[0], qtd: bruto.qtd, sem: [], com: [], trecho });
      continue;
    }

    // Ponto do bacon (pedido do dono, 18/09): a fala decide de quem é o ponto.
    // "bacon bem passado" que a leitora pôs no bife volta para o bacon.
    const pontoBaconFala = tools.pontoBaconDoTexto(trecho);
    if (pontoBaconFala && !bruto.ponto_bacon) bruto.ponto_bacon = pontoBaconFala;
    if (bruto.ponto_bife && pontoBaconFala && !tools.pontoBifeDoTexto(trecho)) bruto.ponto_bife = null;
    // ...e o ponto do bife dito na fala e esquecido pela leitora ("bife e bacon
    // mal passado") vale no lanche que leva bife.
    const pontoBifeFala = tools.pontoBifeDoTexto(trecho);
    if (!bruto.ponto_bife && pontoBifeFala && (trecho !== texto || lanchesLidos <= 1)) bruto.ponto_bife = pontoBifeFala;
    // Ponto do bife em lanche que o cadastro diz não ter bife faria o carrinho
    // recusar o lanche inteiro: some só o ponto, o lanche entra.
    if (bruto.ponto_bife && !tools.temBife(item, com)) bruto.ponto_bife = null;

    plano.itens.push({
      trecho,
      citaProduto: produtosExatos(trecho).length > 0 || tools.nomeCitado(tools.nomesDoItem(item), bruto.trecho || ''),
      qtdDita: NUMERO.test(norm(trecho)),
      item_id: item.id,
      quantidade: qtd,
      remover: sem,
      acrescentar: com,
      ...(bruto.salsicha ? { preparo_salsicha: bruto.salsicha } : {}),
      ...(bruto.ponto_bife ? { ponto_bife: bruto.ponto_bife } : {}),
      ...(bruto.ponto_bacon ? { ponto_bacon: bruto.ponto_bacon } : {}),
      ...(bruto.maionese_a_parte && ehLanche(item) ? { maionese_a_parte: true } : {}),
    });
  }

  const produtosNoCarrinho = new Set((sess.cart || []).map(produtoDaLinha));
  const divididos = new Set();
  const produtosNovos = new Set(plano.itens.map((i) => i.item_id));
  for (const bruto of leitura.correcoes) {
    const c = { ...bruto };
    // Correção de produto que não está no carrinho mas entrou agora como item:
    // é o próprio pedido novo, lido duas vezes. Nada a corrigir.
    const alvo = produtoDaLinha({ id: c.linha });
    if (!produtosNoCarrinho.has(alvo) && produtosNovos.has(alvo)) continue;
    // "Tira tomate egg bacon" é tirar o TOMATE. No teste de 18/09 a leitora
    // mandou tirar a linha inteira — e a linha errada, o X-Tudo.
    if (c.acao === 'tirar' && (c.sem.length || c.com.length)) c.acao = 'alterar';

    let linha = (sess.cart || []).find((l) => l.id === c.linha) || unicaLinhaDoProduto(sess, c.linha);
    // A mensagem citada aponta a linha: citando "2 x tudo" ou "• X Burger x1"
    // do resumo, "tira um" / "esse sem cebola" é daquela linha (dono, 18/09 —
    // o bot perguntava "Em qual item" de novo).
    let apontadas = linhasApontadas(sess, c.trecho || texto);
    if (!apontadas.length && citada) apontadas = linhasApontadas(sess, citada);
    // "Tira tomate egg bacon" com o X Egg Bacon em duas linhas (uma com a
    // maionese à parte): a fala cita o produto, vale para todas as linhas dele.
    if (c.acao === 'alterar' && apontadas.length > 1 &&
        new Set(apontadas.map(produtoDaLinha)).size === 1) {
      for (const l of apontadas) plano.correcoes.push({ ...c, linha: l });
      continue;
    }
    if (apontadas.length === 1) linha = apontadas[0];
    else if (apontadas.length > 1 && !apontadas.includes(linha)) linha = null;

    const lanches = (sess.cart || []).filter((l) => ehLanche(cardapio.itemById(produtoDaLinha(l))));
    // `linhaCerta`: a linha já foi escolhida por "o outro" (ver linhaDoOutro).
    const falaCita = c.linhaCerta || apontadas.includes(linha);
    // Tirar ou mudar a quantidade exige que a fala cite o item. Alterar sem
    // citar só vale quando há um lanche só.
    // Só maionese ("um maionese à parte", "add maionese"): é o sachê, sem
    // perguntar o lanche (regra do dono, 18/09) — cobrarMaionese põe o sachê.
    const soMaionese = c.acao === 'alterar' && [...(c.sem || []), ...(c.com || [])].every((id) => id === 'maionese') &&
      /\bmaionese/.test(norm(c.trecho || texto)) && !/\bsem\s+(?:a\s+)?maionese\b/.test(norm(c.trecho || texto));
    if (soMaionese && (!linha || !falaCita)) continue;
    // Alteração que já vale para todas as linhas do produto: nada a mudar nem
    // a perguntar — o carrinho é mostrado para conferir (pedido #367, 03/10).
    const doProduto = (sess.cart || []).filter((l) => produtoDaLinha(l) === alvo);
    // ("Apenas 1 é sem maionese" fala de parte da linha: segue para a divisão.)
    if (c.acao === 'alterar' && doProduto.length && (c.sem || []).length + (c.com || []).length && !parteDaLinha(texto) &&
        doProduto.every((l) => (c.sem || []).every((id) => (l.removed || []).includes(id)) &&
          (c.com || []).every((id) => (l.added || []).includes(id)))) {
      continue;
    }
    if (!linha || (!falaCita && (c.acao !== 'alterar' || lanches.length > 1))) {
      plano.avisos.push(t(lang, 'guiado_qual_item', { opcoes: (sess.cart || []).map((l) => l.name).join(' ou ') }));
      continue;
    }
    // "Apenas 1 é sem maionese" / "1 x tudo sem maionese e o outro normal",
    // com 2 X Tudo sem maionese no carrinho (+1 781-502-2706, 18/09): a
    // leitora manda "tirar maionese" de quem já está sem — nada muda, e o
    // "outro" virava um 3º lanche. A fala fala de PARTE da linha: K ficam com
    // a observação, o resto volta ao normal.
    const parte = parteDaLinha(texto);
    const obs = (c.sem || []).filter((id) => (linha.removed || []).includes(id));
    const muda = (c.sem || []).some((id) => !(linha.removed || []).includes(id)) ||
      (c.com || []).some((id) => !(linha.added || []).includes(id));
    if (c.acao === 'alterar' && !muda && obs.length && parte && parte < linha.qty) {
      plano.correcoes.push({ acao: 'quantidade', linha, qtd: parte, sem: [], com: [], trecho: c.trecho });
      plano.itens.push({
        trecho: c.trecho || texto, citaProduto: true, qtdDita: true, daDivisao: true,
        item_id: produtoDaLinha(linha), quantidade: linha.qty - parte,
        remover: (linha.removed || []).filter((id) => !obs.includes(id)),
        acrescentar: [...(linha.added || [])],
        ...(linha.pontoBife ? { ponto_bife: linha.pontoBife } : {}),
        ...(linha.pontoBacon ? { ponto_bacon: linha.pontoBacon } : {}),
        ...(linha.maioneseAParte ? { maionese_a_parte: true } : {}),
      });
      divididos.add(produtoDaLinha(linha));
      log.info({ evt: 'guiado', motivo: 'divide_a_linha', linha: linha.id, ficam: parte }, 'observação só em parte da linha');
      continue;
    }
    if (separarParteDaLinha(plano, c, linha, muda, texto)) continue;
    plano.correcoes.push({ ...c, linha });
  }
  // Dividida a linha, item do mesmo produto que a leitora criou ("o outro
  // normal" virou 1 X Tudo sem maionese a mais) sai: a divisão já diz tudo.
  if (divididos.size) {
    plano.itens = plano.itens.filter((i) => i.daDivisao || !divididos.has(i.item_id));
  }

  // "3 xtudo 1 sem cebola": a leitora mandou "3 xtudo" (2), "1 sem cebola" (1)
  // E a frase inteira de novo (3). A linha cujo trecho contém os trechos das
  // outras do mesmo produto, com a quantidade igual à soma delas, é repetição.
  const doProduto = new Map();
  for (const i of plano.itens) doProduto.set(i.item_id, [...(doProduto.get(i.item_id) || []), i]);
  for (const grupo of doProduto.values()) {
    if (grupo.length < 3) continue;
    for (const inteira of grupo) {
      const outras = grupo.filter((i) => i !== inteira);
      const tInteira = norm(inteira.trecho || '');
      if (!tInteira || !outras.every((i) => i.trecho && tInteira.includes(norm(i.trecho)))) continue;
      if (outras.reduce((t, i) => t + i.quantidade, 0) !== inteira.quantidade) continue;
      plano.itens = plano.itens.filter((i) => i !== inteira);
      log.info({ evt: 'guiado', motivo: 'frase_inteira_repetida', produto: inteira.item_id }, 'linha repetida descartada');
      break;
    }
  }

  // O total escrito repetido ("4 xtudo" e "4 xtudo 3 sem maionese", 4 e 4 —
  // DeepSeek, 18/09): antes de mover observações, fica só a linha de trecho
  // mais curto; a outra somaria 8.
  const porProdutoTotal = new Map();
  for (const i of plano.itens) porProdutoTotal.set(i.item_id, [...(porProdutoTotal.get(i.item_id) || []), i]);
  for (const [id, grupo] of porProdutoTotal) {
    const escrito = totalEscrito(texto, cardapio.itemById(id));
    if (!escrito) continue;
    const semObs = (i) => !i.remover.length && !i.acrescentar.length && !i.ponto_bife && !i.ponto_bacon && !i.maionese_a_parte;
    const totais = grupo.filter((i) => semObs(i) && i.quantidade === escrito && i.trecho &&
      totalEscrito(i.trecho, cardapio.itemById(id)) === escrito)
      .sort((a, b) => a.trecho.length - b.trecho.length);
    for (const extra of totais.slice(1)) {
      plano.itens = plano.itens.filter((i) => i !== extra);
      log.info({ evt: 'guiado', motivo: 'total_repetido', produto: id }, 'total escrito repetido descartado');
    }
  }

  // A observação fica na linha cujo trecho a menciona. "2 x egg burger, 1 sem
  // maionese": a leitora pôs o "sem maionese" no total ("2 x egg burger") e
  // deixou o "1 sem maionese" sem nada — ou pôs nos dois (prova de 18/09).
  const mencionaIngrediente = (trecho, id) => {
    const n = norm(trecho || '');
    return [id, modifiers.nomeDe(id, lang)].some((nomeI) => nomeI && n.includes(norm(nomeI)));
  };
  const grupos = new Map();
  for (const i of plano.itens) grupos.set(i.item_id, [...(grupos.get(i.item_id) || []), i]);
  for (const grupo of grupos.values()) {
    if (grupo.length < 2) continue;
    for (const campo of ['remover', 'acrescentar']) {
      const ids = new Set(grupo.flatMap((i) => i[campo]));
      for (const id of ids) {
        const donos = grupo.filter((i) => mencionaIngrediente(i.trecho, id));
        if (!donos.length || donos.length === grupo.length) continue;
        for (const i of grupo) {
          const tem = i[campo].includes(id);
          if (donos.includes(i) && !tem) i[campo] = [...i[campo], id];
          if (!donos.includes(i) && tem) i[campo] = i[campo].filter((x) => x !== id);
        }
        log.info({ evt: 'guiado', motivo: 'observacao_na_linha_certa', produto: grupo[0].item_id, ingrediente: id },
          'observação movida para a linha que a cita');
      }
    }
  }

  // "2 x egg burger, 1 sem maionese": a leitora às vezes devolve duas linhas
  // (2 e 1) com o MESMO trecho, a frase inteira — não dá para saber qual é o
  // total. Com o total escrito no trecho, vira uma linha só com o total; a
  // divisão abaixo separa pelo número colado no "sem" (prova de 18/09).
  const porTrecho = new Map();
  for (const i of plano.itens) {
    const chave = `${i.item_id}|${norm(i.trecho || '')}`;
    porTrecho.set(chave, [...(porTrecho.get(chave) || []), i]);
  }
  for (const grupo of porTrecho.values()) {
    if (grupo.length < 2 || !grupo[0].trecho) continue;
    const escrito = totalEscrito(grupo[0].trecho, cardapio.itemById(grupo[0].item_id));
    if (!escrito) continue;
    const [primeira, ...resto] = grupo;
    primeira.quantidade = escrito;
    for (const campo of ['remover', 'acrescentar']) {
      primeira[campo] = [...new Set(grupo.flatMap((i) => i[campo]))];
    }
    for (const campo of ['ponto_bife', 'ponto_bacon', 'maionese_a_parte']) {
      if (!primeira[campo]) {
        const achado = resto.find((i) => i[campo]);
        if (achado) primeira[campo] = achado[campo];
      }
    }
    plano.itens = plano.itens.filter((i) => !resto.includes(i));
    log.info({ evt: 'guiado', motivo: 'linhas_do_mesmo_trecho', produto: primeira.item_id, total: escrito },
      'linhas repetidas do mesmo trecho viraram o total escrito');
  }

  // "2 xegg burguer 1 sem maionese": a leitora às vezes põe a observação nos
  // dois (teste de 18/09). O número colado no "sem/com" diz quantos levam a
  // observação; o resto vai sem. Só quando o produto veio numa linha só.
  const contagem = new Map();
  for (const i of plano.itens) contagem.set(i.item_id, (contagem.get(i.item_id) || 0) + 1);
  for (const i of [...plano.itens]) {
    if (contagem.get(i.item_id) !== 1 || i.quantidade < 2) continue;
    if (!i.remover.length && !i.acrescentar.length && !i.ponto_bife && !i.ponto_bacon && !i.maionese_a_parte) continue;
    const parte = quantosComObservacao(i.trecho);
    if (!parte || parte >= i.quantidade) continue;
    plano.itens.splice(plano.itens.indexOf(i), 0, {
      ...i, quantidade: i.quantidade - parte, remover: [], acrescentar: [],
      ponto_bife: undefined, ponto_bacon: undefined, maionese_a_parte: undefined,
    });
    i.quantidade = parte;
    log.info({ evt: 'guiado', motivo: 'observacao_em_parte', produto: i.item_id, com_observacao: parte },
      'observação só em parte dos lanches');
  }
  for (const i of plano.itens) {
    if (i.ponto_bife === undefined) delete i.ponto_bife;
    if (i.ponto_bacon === undefined) delete i.ponto_bacon;
    if (i.maionese_a_parte === undefined) delete i.maionese_a_parte;
  }

  // "2 x egg bacon, 1 com maionese à parte": a leitora às vezes devolve o total
  // (2) E a especificação (1), somando 3. A linha que diz o total cita o
  // produto e não tem observação; as especificações não citam o produto. Elas
  // saem do total. "2 x tudo e 1 x tudo sem cebola" continua 3: ali a segunda
  // linha cita o produto.
  const porProduto = new Map();
  for (const i of plano.itens) porProduto.set(i.item_id, [...(porProduto.get(i.item_id) || []), i]);
  for (const grupo of porProduto.values()) {
    const semObservacao = (i) => !i.remover.length && !i.acrescentar.length && !i.ponto_bife && !i.ponto_bacon && !i.maionese_a_parte;
    const especificacoes = grupo.filter((i) => !i.citaProduto);
    // "2 x egg burger, 1 sem maionese": a leitora às vezes copia o "sem
    // maionese" também na linha do total (prova de 18/09). Total com o número
    // escrito que só repete observações das especificações é o total puro.
    const escritoAqui = totalEscrito(texto, cardapio.itemById(grupo[0].item_id));
    const citando = grupo.filter((i) => i.citaProduto);
    if (especificacoes.length && citando.length === 1 && escritoAqui && citando[0].quantidade === escritoAqui &&
        !semObservacao(citando[0])) {
      const t0 = citando[0];
      const dasEspecificacoes = (campo) => new Set(especificacoes.flatMap((i) => i[campo]));
      const repete = t0.remover.every((id) => dasEspecificacoes('remover').has(id)) &&
        t0.acrescentar.every((id) => dasEspecificacoes('acrescentar').has(id)) &&
        (!t0.ponto_bife || especificacoes.some((i) => i.ponto_bife === t0.ponto_bife)) &&
        (!t0.ponto_bacon || especificacoes.some((i) => i.ponto_bacon === t0.ponto_bacon)) &&
        (!t0.maionese_a_parte || especificacoes.some((i) => i.maionese_a_parte));
      if (repete) {
        t0.remover = []; t0.acrescentar = [];
        delete t0.ponto_bife; delete t0.ponto_bacon; delete t0.maionese_a_parte;
      }
    }
    // O total escrito repetido em duas linhas ("4 xtudo" e "4 xtudo 3 sem
    // maionese", 4 cada — DeepSeek, 18/09) conta uma vez só.
    if (escritoAqui) {
      const repetidos = grupo.filter((i) => i.citaProduto && semObservacao(i) && i.quantidade === escritoAqui);
      for (const extra of repetidos.slice(1)) {
        extra.quantidade = 0;
        log.info({ evt: 'guiado', motivo: 'total_repetido', produto: extra.item_id }, 'total escrito repetido descartado');
      }
    }
    const totais = grupo.filter((i) => i.citaProduto && semObservacao(i) && i.quantidade > 0);
    const soma = especificacoes.reduce((t, i) => t + i.quantidade, 0);
    // Só desconta quando a linha do total é o número que ele escreveu e a soma
    // passou dele: se a leitora já separou certo (1 + 1 de 2), nada muda.
    const escrito = totalEscrito(texto, cardapio.itemById(grupo[0].item_id));
    if (totais.length === 1 && especificacoes.length && escrito &&
        totais[0].quantidade === escrito && totais[0].quantidade + soma > escrito &&
        totais[0].quantidade >= soma) {
      totais[0].quantidade -= soma;
      log.info({ evt: 'guiado', motivo: 'total_e_especificacao', produto: totais[0].item_id, restam: totais[0].quantidade },
        'especificação descontada do total');
    }
  }
  plano.itens = plano.itens.filter((i) => i.quantidade > 0);

  // O cliente escreveu o total ("3 x tudo") e a soma anotada deu outro número:
  // anota o que foi lido e pergunta. Frase como a do #155 ("3 x tudo, os 2...,
  // 1 sem alface, 1 com banana") é ambígua até para gente.
  for (const [id, grupo] of porProduto) {
    const total = totalEscrito(texto, cardapio.itemById(id));
    let soma = grupo.filter((i) => i.quantidade > 0).reduce((t, i) => t + i.quantidade, 0);
    // "Quero 3 xtudo 2 sem maionese": a leitora às vezes anota só os 2 sem
    // maionese (dono, 18/09). Escrito o total e só lidas unidades com
    // observação, o que falta é o lanche normal.
    const vivos = grupo.filter((i) => i.quantidade > 0);
    const comObs = (i) => i.remover.length || i.acrescentar.length || i.ponto_bife || i.ponto_bacon || i.maionese_a_parte;
    if (total && soma && soma < total && vivos.every(comObs) && quantosComObservacao(texto)) {
      plano.itens.push({
        trecho: texto, citaProduto: true, qtdDita: true, item_id: id,
        quantidade: total - soma, remover: [], acrescentar: [],
      });
      log.info({ evt: 'guiado', motivo: 'resto_normal', produto: id, normais: total - soma }, 'o resto do total é normal');
      soma = total;
    }
    if (total && soma && soma !== total) {
      plano.avisos.push(t(lang, 'guiado_confere_total', { total, soma, produto: nome(cardapio.itemById(id), lang) }));
    }
  }

  // "Não é egg bacon, quero x egg bacon": o produto novo, sem número dito,
  // herda a quantidade e as observações do que saiu.
  const tiradas = plano.correcoes.filter((c) => c.acao === 'tirar');
  if (tiradas.length === 1) {
    const saiu = tiradas[0].linha;
    for (const i of plano.itens) {
      if (i.qtdDita) continue;
      i.quantidade = saiu.qty;
      if (saiu.maioneseAParte && !i.maionese_a_parte) i.maionese_a_parte = true;
      if (saiu.pontoBife && !i.ponto_bife) i.ponto_bife = saiu.pontoBife;
      if (saiu.pontoBacon && !i.ponto_bacon) i.ponto_bacon = saiu.pontoBacon;
    }
  }

  // R1/R8: acréscimo sem lanche indicado vai no único lanche possível; com
  // mais de um, pergunta em qual.
  for (const alvo of plano.alvos) {
    const novosLanches = plano.itens.filter((i) => ehLanche(cardapio.itemById(i.item_id)));
    const noCarrinho = (sess.cart || []).filter((l) => ehLanche(cardapio.itemById(produtoDaLinha(l))));
    if (novosLanches.length + noCarrinho.length === 1) {
      const aParte = alvo.ingrediente === 'maionese_a_parte';
      if (novosLanches.length) {
        if (aParte) novosLanches[0].maionese_a_parte = true;
        else novosLanches[0].acrescentar = [...new Set([...novosLanches[0].acrescentar, alvo.ingrediente])];
      } else {
        plano.correcoes.push({
          acao: 'alterar', linha: noCarrinho[0], sem: [], com: aParte ? [] : [alvo.ingrediente],
          ...(aParte ? { maionese_a_parte: true } : {}), trecho: alvo.trecho,
        });
      }
      alvo.resolvido = true;
    }
  }
  plano.alvos = plano.alvos.filter((a) => !a.resolvido);
  cobrarMaionese(plano, texto);
  return plano;
}

/**
 * Maionese (regra do dono, 18/09 à tarde): sachê de maionese e maionese são a
 * mesma coisa. "Add maionese", "maionese extra", "com maionese" e "maionese
 * à parte" cobram $1 cada (o sachê); "sem maionese" só tira, de graça.
 *
 * - maionese que a leitora pôs DENTRO do lanche vira sachê (1 por lanche);
 * - cada lanche com maionese à parte leva 1 sachê — sem cobrar em dobro se a
 *   leitora já leu o sachê;
 * - "Add maionese" que a leitora não leu (18/09, DeepSeek devolveu vazio) é
 *   pego aqui pela própria fala.
 */
const MAIONESE_A_PARTE = /\b(?:(\d+|um|uma|dois|duas|tres)\s+)?maioneses?\s+(?:a|à)?\s*(?:[po]arte|parte|separad[ao]s?)\b/;
const PEDE_MAIONESE = /\b(?:add|adiciona\w*|acrescenta\w*|coloca\w*|poe|bota|mais|quero|manda)\s+(?:(\d+|um|uma|dois|duas|tres)\s+)?(?:sache\w*\s+(?:de\s+)?)?maioneses?\b|\bmaioneses?\s+(?:extra|adicional|a mais)\b|\b(\d+|um|uma|dois|duas|tres)?\s*sache\w*\b/;

function cobrarMaionese(plano, texto) {
  if (!cardapio.itemById('sache_maionese') || !cardapio.disponivel(cardapio.itemById('sache_maionese'))) return;
  const qtdDoItem = (i) => (Number.isInteger(i.quantidade) ? i.quantidade : 1);
  // "Add maionese" com 2 lanches: a leitora pôs 2 sachês. Sem número dito, é 1.
  for (const i of plano.itens) {
    if (i.item_id === 'sache_maionese' && !i.qtdDita && !NUMERO.test(norm(texto))) i.quantidade = 1;
  }
  let sachesLidos = plano.itens.filter((i) => i.item_id === 'sache_maionese').reduce((t, i) => t + qtdDoItem(i), 0);
  let faltam = 0;

  for (const i of plano.itens) {
    if (i.item_id === 'sache_maionese') continue;
    if (i.acrescentar.includes('maionese')) {
      i.acrescentar = i.acrescentar.filter((id) => id !== 'maionese');
      faltam += qtdDoItem(i);
    }
    if (i.maionese_a_parte) faltam += qtdDoItem(i);
  }
  for (const c of plano.correcoes) {
    if ((c.com || []).includes('maionese')) {
      c.com = c.com.filter((id) => id !== 'maionese');
      faltam += c.linha?.qty || 1;
    }
    if (c.maionese_a_parte && !c.linha?.maioneseAParte) faltam += c.linha?.qty || 1;
  }

  const n = norm(texto);
  if (!faltam && !sachesLidos && !/\bsem\s+(?:a\s+)?maionese\b/.test(n)) {
    const m = n.match(PEDE_MAIONESE) || n.match(MAIONESE_A_PARTE);
    if (m) {
      const numero = m[1] || m[2];
      faltam = numero ? (EXTENSO[numero] || Number(numero) || 1) : 1;
      log.info({ evt: 'guiado', motivo: 'maionese_pela_fala', qtd: faltam }, 'pedido de maionese pego pela fala');
    }
  }

  const aMais = faltam - sachesLidos;
  if (aMais > 0) {
    plano.itens.push({
      trecho: 'maionese', citaProduto: true, qtdDita: true, item_id: 'sache_maionese',
      quantidade: aMais, remover: [], acrescentar: [],
    });
  }
}

function unicaLinhaDoProduto(sess, produtoId) {
  const linhas = (sess.cart || []).filter((l) => produtoDaLinha(l) === produtoId);
  return linhas.length === 1 ? linhas[0] : null;
}

// ---------------------------------------------------------------- aplicar

/** A leitura trouxe algo além do troco? */
function mudouAlgo(l) {
  return Boolean(l.itens.length || l.ambiguos.length || l.correcoes.length || l.refazer_lista ||
    l.concluiu_itens || l.entrega || l.cidade || l.endereco || l.nome || l.pagamento ||
    l.confirma_resumo || l.pergunta || l.cancelar);
}

function carrinhoComoTexto(sess) {
  return JSON.stringify((sess.cart || []).map((l) => [l.id, l.qty]));
}

/**
 * Mudança de item depois do resumo invalida o resumo — mesmo tratamento que o
 * agente dá (`executarFerramenta`): o carrinho reabre e um resumo novo sai.
 */
function reabrirParaEdicao(sess) {
  if (['CONFIRM', 'PAYMENT_METHOD', 'CASH_CHANGE'].includes(sess.state)) {
    sess.state = 'ORDER';
    sess.editingCart = true;
    sess.escolhaItensConcluida = true;
    sess.aguardandoMaisItens = false;
  }
}

/**
 * A resposta a "Me passa seu nome." é o nome — livre, como o endereço (dono,
 * 26/09).
 *
 * 25/09 21h57: a cliente respondeu "Ingred" duas vezes, a leitora devolveu
 * nome vazio (confundiu com "ingrediente") e o bot repetiu a pergunta até ela
 * desistir; em 24/09 a trava de palavra recusou "Stefany". Quando a ÚNICA
 * pergunta em aberto é o nome e a leitora não achou mais nada na mensagem
 * (lanche, endereço, pagamento, pergunta), o texto inteiro é o nome, sem
 * passar pelas travas de palavra de `definir_cadastro`.
 */
function respostaAoNome(sess, leitura, texto) {
  const lang = sess.lang || 'pt';
  if (sess.name || !sess.cart.length) return null;
  if (estado(sess).ultimaPergunta !== t(lang, 'collect_name')) return null;
  const leuOutraCoisa = leitura.itens?.length || leitura.correcoes?.length || leitura.ambiguos?.length ||
    leitura.entrega || leitura.cidade || leitura.endereco || leitura.pagamento || leitura.pergunta ||
    leitura.cancelar || leitura.confirma_resumo || leitura.refazer_lista;
  if (leuOutraCoisa) return null;
  const limpo = entrada.curto(String(texto || '').trim().replace(/\s+/g, ' '), entrada.LIMITES.nome);
  // Única exceção: o que não é tentativa de nome ("Ok" virava o nome na
  // comanda — Vanessa, 13/09), só pontuação ou só emoji.
  if (!/\p{L}/u.test(limpo) || NAO_RESPONDE_NOME.test(norm(limpo))) return null;
  return limpo || null;
}
const NAO_RESPONDE_NOME = /^(?:ok|okay|okk|sim|s|nao|n|oi|ola|opa|obrigad[oa]|obg|valeu|vlw|beleza|blz|certo|pode|pronto|ta|ja|hein|oque|o que|como|que|qual)$/;

async function aplicar(sess, plano, leitura, texto, send) {
  const lang = sess.lang || 'pt';
  const contexto = { textoCliente: texto };
  const antes = carrinhoComoTexto(sess);
  const resultado = { avisos: [...plano.avisos], respostas: [], sistemaRespondeu: false };

  if (leitura.refazer_lista && plano.itens.length) {
    // #155: a lista mandada de novo substitui o carrinho — somar foi o que
    // levou três lanches a $252.
    reabrirParaEdicao(sess);
    sess.cart = [];
  }

  for (const c of plano.correcoes) {
    reabrirParaEdicao(sess);
    if (c.acao === 'tirar') {
      tools.carrinho.definirQuantidade(sess, { item_id: c.linha.id, quantidade: 0 });
    } else if (c.acao === 'quantidade' && c.qtd != null) {
      tools.carrinho.definirQuantidade(sess, { item_id: c.linha.id, quantidade: c.qtd });
    } else if (c.acao === 'alterar') {
      const item = cardapio.itemById(produtoDaLinha(c.linha));
      const removiveis = new Set(modifiers.removiveis(item, lang).map((i) => i.id));
      const acrescentaveis = new Set(modifiers.adicionais(item, lang).map((i) => i.id));
      const r = tools.carrinho.personalizar(sess, {
        item_id: c.linha.id,
        linha_exata: true,
        quantidade: c.linha.qty,
        remover: (c.sem || []).filter((id) => removiveis.has(id)),
        acrescentar: (c.com || []).filter((id) => acrescentaveis.has(id)),
        ...(c.ponto_bife ? { ponto_bife: c.ponto_bife } : {}),
        ...(c.ponto_bacon ? { ponto_bacon: c.ponto_bacon } : {}),
        ...(c.maionese_a_parte ? { maionese_a_parte: true } : {}),
      });
      if (r?.bloqueiaFluxo) {
        log.warn({ evt: 'guiado', motivo: 'alteracao_recusada', resultado: r.resultado }, 'alteração não aplicada');
        // Não some calada (Daniela, 30/09: o "sem ovo" foi recusado e ninguém soube).
        resultado.avisos.push(t(lang, 'guiado_alteracao_nao_aplicada', { trecho: String(c.trecho || '').trim() }));
      }
    }
  }

  for (const { qtdDita: _dita, trecho: _trecho, citaProduto: _cita, ...i } of plano.itens) {
    reabrirParaEdicao(sess);
    tools.carrinho.adicionar(sess, i);
  }
  if (plano.itens.length || plano.ambiguos.length === 0) estado(sess).pendente = null;

  const mudou = carrinhoComoTexto(sess) !== antes;
  resultado.carrinhoMudou = mudou;

  if (leitura.concluiu_itens && sess.cart.length) {
    sess.escolhaItensConcluida = true;
    sess.aguardandoMaisItens = false;
    sess.editingCart = false;
  }

  // Logística, na ordem das perguntas. As ferramentas de sempre, com a fala
  // do cliente como contexto: elas já conferem nome, cidade e pagamento.
  // Pediu o jeito de receber que está desligado no painel (23/11): avisa o
  // que existe, em vez de repetir "Entrega ou retirada?".
  if (leitura.entrega === 'entrega' && !delivery.isDeliveryEnabled() && delivery.isPickupEnabled()) {
    resultado.respostas.push(soRetirada(lang));
    leitura.entrega = null;
  } else if (leitura.entrega === 'retirada' && !delivery.isPickupEnabled() && delivery.isDeliveryEnabled()) {
    resultado.respostas.push(t(lang, 'guiado_so_entrega'));
    leitura.entrega = null;
  }
  // 13/12 (17816581376): mandou só "267 highland ave" e depois "Malden", sem
  // escrever "entrega". A trava de `definir_entrega` pede a palavra no texto;
  // o tipo ficou em branco, a cidade foi descartada e o pedido nunca saiu —
  // ele pagou pelo Zelle. Endereço escrito pelo cliente, ou cidade que a loja
  // atende, com o tipo ainda em aberto, já é o pedido de entrega.
  const enderecoSemDizerEntrega = !sess.orderType && sess.cart.length && leitura.entrega !== 'retirada' &&
    delivery.isDeliveryEnabled() && delivery.getCities().length &&
    (leitura.endereco || (leitura.cidade && delivery.acharCidade(leitura.cidade)));
  if (enderecoSemDizerEntrega) {
    await tools.executar('definir_entrega', { tipo: 'delivery' }, sess, send, {});
    if (sess.orderType === 'delivery') {
      leitura.entrega = null;
      sess.escolhaItensConcluida = true;
      sess.aguardandoMaisItens = false;
    }
  }
  if (leitura.entrega && sess.cart.length) {
    await tools.executar('definir_entrega', { tipo: leitura.entrega === 'entrega' ? 'delivery' : 'pickup' }, sess, send, contexto);
    sess.escolhaItensConcluida = true;
    sess.aguardandoMaisItens = false;
  }
  if (leitura.cidade && sess.orderType === 'delivery') {
    await tools.executar('definir_cidade', { cidade: leitura.cidade }, sess, send, contexto);
  }
  if (leitura.endereco && sess.orderType === 'delivery') {
    await tools.executar('definir_endereco', { endereco: leitura.endereco }, sess, send, contexto);
  }
  const nomeRespondido = respostaAoNome(sess, leitura, texto);
  if (nomeRespondido) {
    sess.name = nomeRespondido;
  } else if (leitura.nome && norm(texto).includes(norm(leitura.nome))) {
    // R10: nome só se está escrito na mensagem — "Ok" virou "Ana" (Vanessa, 13/09).
    await tools.executar('definir_cadastro', { nome: leitura.nome }, sess, send, contexto);
  }

  if (leitura.pagamento === 'cartao') {
    resultado.respostas.push(t(lang, 'guiado_cartao'));
  } else if (leitura.pagamento && sess.cart.length) {
    // R11: trocar a forma de pagamento vale até o pedido ser confirmado.
    if (sess.paymentMethod && sess.paymentMethod !== leitura.pagamento && !sess.orderId) {
      sess.paymentMethod = null;
      sess.changeFor = null;
    }
    if (!sess.paymentMethod) {
      const r = await tools.executar('definir_pagamento', { metodo: leitura.pagamento }, sess, send, contexto);
      if (r?.entregouAoFluxo) resultado.sistemaRespondeu = true;
    }
  }

  // Troco não é tratado (decisão do dono, 18/09): quem fala de troco ouve só
  // "Ok" — nada é registrado nem conferido.
  resultado.soTroco = Boolean(leitura.troco) && !mudouAlgo(leitura);

  if (sess.state === 'CONFIRM' && !mudou && leitura.confirma_resumo) {
    if (leitura.confirma_resumo === 'sim') await tools.executar('confirmar_resumo', {}, sess, send, contexto);
    else await require('../bot/handlers/order').handleConfirm(sess, 'não', send);
    resultado.sistemaRespondeu = true;
  }

  return resultado;
}

// ------------------------------------------------------------ perguntas

/**
 * "Tá fazendo entrega?" (21/11, 18572515777): "Sim! 🛵" antes da lista. Com o
 * bot aberto a entrega está funcionando (dono). Não vale quando cita lugar
 * ("entregam em Boston?") ou pergunta a taxa — ali a lista é a resposta.
 */
function simEntrega(lang, texto) {
  const n = norm(texto || '');
  const perguntaSeEntrega = /\b(?:entrega|entregas|entregam|entregando|entregar|delivery|deliver|deliveries)\b/.test(n) &&
    !/\b(?:em|no|na|pra|para|ate|in|to|taxa|taxas|valor|preco|quanto|custa|fee|cost)\b/.test(n);
  return perguntaSeEntrega && delivery.getCities().some((c) => c.active !== false) ? `${t(lang, 'guiado_sim_entrega')} ` : '';
}

/**
 * "Quanto ficou?" com o carrinho vazio: o total do último pedido deste
 * telefone nas últimas 6 horas (cancelado ou recusado não conta). Null se não
 * houver — aí a pergunta segue o caminho de sempre.
 */
async function totalDoUltimoPedido(sess, lang) {
  try {
    const [pedido] = await require('../db/queries').getOrdersByPhone(sess.phone, 1);
    if (!pedido || ['cancelled', 'rejected'].includes(pedido.status)) return null;
    if (Date.now() - new Date(pedido.created_at).getTime() > 6 * 60 * 60 * 1000) return null;
    const taxa = Number(pedido.delivery_fee) || 0;
    log.info({ evt: 'guiado', pergunta: 'total_ultimo_pedido', pedido: pedido.id }, 'total do último pedido respondido pelo banco');
    return t(lang, 'guiado_total_ultimo_pedido', {
      pedido: pedido.id,
      total: Number(pedido.total).toFixed(2),
      taxa: taxa ? t(lang, 'guiado_total_com_entrega', { taxa: taxa.toFixed(2) }) : '',
    });
  } catch (err) {
    log.error({ evt: 'guiado', err }, 'falha ao buscar o último pedido');
    return null;
  }
}

/** "O que vai querer hoje?" com o convite para o site, como nas boas-vindas. */
function oQueVaiQuerer(lang) {
  return require('../services/site-link').acrescentar(t(lang, 'guiado_o_que_vai_querer'), 'boas_vindas', lang);
}

/** "No momento estamos só com retirada no balcão (endereço)." */
function soRetirada(lang) {
  const end = delivery.enderecoRetirada();
  return end ? t(lang, 'guiado_so_retirada', { endereco: end }) : t(lang, 'guiado_so_retirada_sem_endereco');
}

/**
 * "Vcs faz entrega em medefod?" (13/12, 18573286963): perguntou de UMA cidade
 * e recebeu a lista inteira. Cidade atendida: "Sim! Entregamos em Medford,
 * taxa…"; fora da área: "Ainda não entregamos em…". Só quando a cidade está
 * escrita na mensagem (a leitora não inventa lugar); sem cidade, a lista.
 */
function respostaDaCidade(sess, lang, texto, cidadeLida) {
  const fala = norm(texto || '');
  const escrita = String(cidadeLida || '').trim();
  const lida = escrita && escrita.length <= 40 && fala.includes(norm(escrita)) ? escrita : '';
  const noTexto = delivery.extrairCidadeEndereco(texto);
  const cidade = (noTexto || lida) ? delivery.acharCidade(noTexto || lida) : null;
  if (cidade) {
    const taxa = Number(cidade.delivery_fee) || 0;
    const sim = taxa > 0
      ? t(lang, 'guiado_entrega_cidade_sim', { cidade: cidade.label, taxa: taxa.toFixed(2) })
      : t(lang, 'guiado_entrega_cidade_sim_gratis', { cidade: cidade.label });
    return (sess.cart || []).length ? sim : `${sim}\n\n${oQueVaiQuerer(lang)}`;
  }
  const pedida = lida;
  if (pedida) {
    const lista = delivery.nomesDasCidades().join(', ');
    const retirada = delivery.isPickupEnabled() ? ` ${t(lang, 'guiado_entrega_cidade_retirada')}` : '';
    return t(lang, 'guiado_entrega_cidade_nao', { cidade: pedida, lista }) + retirada;
  }
  return null;
}

function tabelaDeCidades(lang) {
  return delivery.getCities().map((c) => `• ${c.label} — $${Number(c.delivery_fee).toFixed(2)}`).join('\n');
}

async function repassarParaEquipe(sess, texto) {
  const quem = sess.name ? `${sess.name} (+${sess.phone})` : `+${sess.phone}`;
  const mensagem = require('../texto').paraAdmin(`❓ *${quem}* perguntou:\n"${String(texto).slice(0, 400)}"`);
  const envios = await Promise.all(notify.admins().map((admin) => notify.send(admin, mensagem).catch(() => false)));
  return envios.some(Boolean);
}

/** Resposta fixa para a pergunta, ou repasse para a equipe. Nunca improviso. */
async function responderPergunta(sess, pergunta, texto, leitura = {}) {
  const lang = sess.lang || 'pt';
  switch (pergunta) {
    case 'cartao':
      return t(lang, 'guiado_cartao');
    case 'taxa_entrega':
      // Entrega desligada no painel: só retirada (23/11), não a lista vazia.
      if (!delivery.isDeliveryEnabled()) return soRetirada(lang);
      if (sess.city) return t(lang, 'delivery_fee_city', { city: sess.city.label, fee: Number(sess.city.delivery_fee).toFixed(2) });
      {
        const naCidade = respostaDaCidade(sess, lang, texto, leitura.cidade);
        if (naCidade) return naCidade;
      }
      return `${simEntrega(lang, texto)}${t(lang, 'guiado_taxas')}\n${tabelaDeCidades(lang)}`;
    case 'cidades': {
      if (!delivery.isDeliveryEnabled()) return soRetirada(lang);
      const naCidade = respostaDaCidade(sess, lang, texto, leitura.cidade);
      if (naCidade) return naCidade;
      return `${simEntrega(lang, texto)}${t(lang, 'guiado_taxas')}\n${tabelaDeCidades(lang)}`;
    }
    case 'horario':
      return schedule.horarioTexto(lang);
    case 'cardapio': {
      // "Vcs tem chicken nugget?" a leitora marca como cardápio (13/11,
      // 17744629082). Antes do link, a resposta que o dono cadastrou — só
      // quando a mensagem não é um simples "manda o cardápio".
      if (!/\b(?:cardapio|menu|catalogo)\b/.test(norm(texto || ''))) {
        const perguntas = require('../services/perguntas');
        const achada = await perguntas.escolher(sess, texto);
        if (achada) {
          log.info({ evt: 'guiado', pergunta: 'cadastrada', id: achada.id, de: 'cardapio' }, 'pergunta respondida pelo cadastro do painel');
          return achada.resposta;
        }
      }
      // Perguntou do cardápio: o site no lugar do link do catálogo (dono, 09/10).
      const site = require('../services/site-link').frase('cardapio', lang);
      return site || t(lang, 'guiado_menu_escreva');
    }
    case 'tempo': {
      // Vale o que ele PERGUNTOU, não o que já escolheu: quem ia retirar
      // perguntou "e pra entregar quantos minutos?" e ouviu o prazo da
      // retirada duas vezes (cliente de 20/09).
      const perg = norm(texto || '');
      const sobreEntrega = /entreg|delivery|\bleva(?:r)?\s+ate\b/.test(perg);
      const sobreRetirada = /retir|busca|\bpegar\b|\bbalcao\b|pickup/.test(perg);
      if (sobreEntrega && !sobreRetirada) return prazoPedido(lang, 'delivery');
      if (sobreRetirada && !sobreEntrega) return prazoPedido(lang, 'pickup');
      if (sess.orderType && !sobreEntrega && !sobreRetirada) return prazoPedido(lang, sess.orderType);
      return `${t(lang, 'guiado_tempo_retirada')} ${prazoPedido(lang, 'pickup')}\n` +
        `${t(lang, 'guiado_tempo_entrega')} ${prazoPedido(lang, 'delivery')}`;
    }
    default: {
      // Pergunta livre (outra): antes da equipe, o Zelle e as perguntas que o
      // dono cadastrou no painel (docs/PERGUNTAS.md, 13/11). Status do pedido,
      // fiado e promoção seguem direto para a equipe, como antes.
      if (pergunta === 'outra') {
        // "Me manda o valor" / "quanto ficou?" com pedido em montagem: o total,
        // escrito pelo código (13/11, 17815021733: ia para a equipe). "Quanto
        // custa o X Tudo?" cita produto e não entra aqui.
        const pergN = norm(texto || '');
        // "Posso perguntar alguma coisa?": convite, não a equipe (21/11).
        if (ehPedidoDePergunta(texto)) {
          log.info({ evt: 'guiado', pergunta: 'posso_perguntar' }, '"posso perguntar?" respondido com o convite');
          return t(lang, 'guiado_pode_perguntar');
        }
        // "Quanto que ficaria?" junto com os lanches (21/11, 18572103133, em
        // áudio): o total também, mesmo citando produto. "Quanto custa o X
        // Bacon?" continua fora — é o preço de um produto.
        const totalDoPedido = /\bquanto\s+(?:que\s+)?(?:ficaria|seria|daria|sairia|fica|ficou|vai ficar|vai dar|vai sair|deu|da)\b|\b(?:o|qual o|qual e o|me passa o|me manda o)\s+(?:valor\s+)?total\b/.test(pergN) &&
          !/\bquanto\s+(?:que\s+)?(?:custa|e|sai)\s+(?:o|a|um|uma|cada)\b/.test(pergN);
        // "No total ficar quantos?", "ficou 34 então?", "Cuánto es" (05/12).
        const pedeTotal = !produtosExatos(texto || '').length &&
          /\b(?:valor|total|quanto (?:que )?(?:ficou|fica|ficar|ficaria|deu|da|e|sai|saiu|vai dar|vai ficar|devo|tenho que pagar)|ficou \d+|ficar quantos?|cuanto (?:es|sale|queda|seria|cuesta)|how much)\b/.test(pergN);
        if (pedeTotal && !(sess.cart || []).length) {
          // Carrinho vazio: a cliente pergunta do pedido que já fechou (as duas
          // de 03/12 escreveram numa conversa nova). O total gravado no banco.
          const resposta = await totalDoUltimoPedido(sess, lang);
          if (resposta) return resposta;
        }
        if ((sess.cart || []).length && (pedeTotal || (!produtosExatos(texto || '').length &&
            /\b(?:valor|total|quanto (?:ficou|fica|deu|da|vai dar|vai ficar|e|sai|saiu|tenho que pagar|devo)|qual o preco|quanto custa tudo)\b/.test(pergN)) ||
            totalDoPedido)) {
          const order = require('../bot/handlers/order');
          const subtotal = session.subtotalDoCarrinho(sess.cart);
          const cidade = sess.orderType === 'delivery' && sess.city?.id ? delivery.getCityById(sess.city.id) : null;
          const taxa = cidade ? Number(delivery.getDeliveryFee(cidade, subtotal)) || 0 : 0;
          const linhasValor = [`${t(lang, 'guiado_valor_titulo')}\n${order.summaryLines(sess.cart, lang)}`,
            `Subtotal: $${subtotal.toFixed(2)}`];
          if (cidade) linhasValor.push(`${t(lang, 'guiado_valor_taxa')} (${cidade.label}): $${taxa.toFixed(2)}`);
          linhasValor.push(`*Total: $${(subtotal + taxa).toFixed(2)}*` +
            (sess.orderType === 'delivery' && !cidade ? ` ${t(lang, 'guiado_valor_sem_taxa')}` : ''));
          log.info({ evt: 'guiado', pergunta: 'valor' }, 'valor do pedido respondido pelo código');
          return linhasValor.join('\n');
        }
        if (/\bzel+e\b/.test(norm(texto || ''))) {
          const z = require('../services/zelle');
          if (z.configurado()) {
            const d = z.destinatario();
            const contato = d.telefone
              ? `(${d.telefone.slice(-10, -7)}) ${d.telefone.slice(-7, -4)}-${d.telefone.slice(-4)}`
              : d.email;
            log.info({ evt: 'guiado', pergunta: 'zelle' }, 'pergunta do Zelle respondida pela configuração');
            return t(lang, 'guiado_zelle_dados', { nome: d.nome, contato });
          }
        }
        const perguntas = require('../services/perguntas');
        const achada = await perguntas.escolher(sess, texto);
        if (achada) {
          log.info({ evt: 'guiado', pergunta: 'cadastrada', id: achada.id }, 'pergunta respondida pelo cadastro do painel');
          return achada.resposta;
        }
        perguntas.anotarPendente(texto);
      }
      const foi = await repassarParaEquipe(sess, texto);
      log.info({ evt: 'guiado', pergunta, repassada: foi }, 'pergunta fora da lista enviada à equipe');
      return t(lang, foi ? 'guiado_equipe' : 'atendimento_indisponivel');
    }
  }
}

// --------------------------------------------------------------- resposta

function perguntaDeAmbiguidade(sess, a) {
  const lang = sess.lang || 'pt';
  const nomes = a.opcoes.map((id) => nome(cardapio.itemById(id), lang)).join(', ');
  estado(sess).pendente = { tipo: 'qual', trecho: a.trecho, qtd: a.qtd, opcoes: a.opcoes };
  return t(lang, 'guiado_qual', { trecho: a.trecho, opcoes: nomes });
}

function perguntaDePreparo(sess, preparo) {
  const lang = sess.lang || 'pt';
  estado(sess).pendente = { tipo: 'preparo', ingrediente: preparo.ingrediente, qtd: preparo.qtd };
  return t(lang, 'guiado_junto_ou_a_parte', {
    ingrediente: nome(cardapio.itemById(preparo.ingrediente), lang) ||
      modifiers.nomeDe(preparo.ingrediente, lang),
  });
}

function perguntaDeAlvo(sess, alvo) {
  const lang = sess.lang || 'pt';
  const lanches = (sess.cart || []).filter((l) => ehLanche(cardapio.itemById(produtoDaLinha(l))));
  estado(sess).pendente = { tipo: 'alvo', ingrediente: alvo.ingrediente };
  const opcoes = lanches.map((l) => l.name).join(' ou ');
  if (alvo.ingrediente === 'maionese_a_parte') return t(lang, 'guiado_qual_lanche_maionese', { opcoes });
  return t(lang, 'guiado_qual_lanche', { ingrediente: modifiers.nomeDe(alvo.ingrediente, lang), opcoes });
}

// "Tenho mais coisa para pedir", "quero mais", "falta pedir", "vou acrescentar".
const QUER_MAIS = /\b(?:mais (?:coisa|coisas|itens?|algo|um pedido)|(?:tenho|tem|vou|quero|queria|gostaria de|preciso|deixa eu) (?:pedir |colocar |por )?mais|falt(?:a|ou) (?:pedir|coisa|item|algo|mais)|esqueci (?:de pedir|uma coisa|um)|acrescentar|adicionar|incluir)\b/;

async function responder(sess, resultado, plano, leitura, texto, send) {
  const lang = sess.lang || 'pt';
  if (resultado.soTroco) {
    await send(t(lang, 'guiado_ok'));
    return;
  }
  const partes = [...resultado.avisos];
  const respondeuCartao = resultado.respostas.includes(t(lang, 'guiado_cartao'));

  if (resultado.carrinhoMudou && sess.cart.length) {
    // A saída para quem se perdeu no meio do pedido vai junto do carrinho
    // (pedido do dono, 22/09): o indeciso recomeça sem precisar perguntar.
    partes.push(`${t(lang, 'guiado_anotei')}\n${require('../bot/handlers/order').summaryLines(sess.cart, lang)}` +
      `\n\n${t(lang, 'guiado_dica_recomecar')}`);
  } else if (sess.cart.length && !partes.length && !resultado.estavaNoResumo &&
      (leitura.correcoes?.length || leitura.itens?.length)) {
    // Pediu mudança e nada mudou (já estava assim): mostra o carrinho para o
    // cliente conferir, em vez de só a próxima pergunta (pedido #367, 03/10).
    partes.push(`${t(lang, 'guiado_ja_anotado')}\n${require('../bot/handlers/order').summaryLines(sess.cart, lang)}`);
  } else if (resultado.carrinhoMudou && !sess.cart.length) {
    // Tirou o único item: o bot entendeu e tirou, mas sem carrinho caía no
    // "Não entendi. Me diz o nome do lanche" (07/11, "Não precisa da coca não").
    partes.push(t(lang, 'guiado_carrinho_vazio_apos_tirar'));
  }
  for (const r of resultado.respostas) partes.push(r);
  if (!resultado.carrinhoMudou && !plano.ambiguos.length && ehPerguntaSeVende(texto)) {
    // "Vocês vendem burger hoje?": responde que tem (ou que acabou) e convida
    // a pedir, no lugar do horário ou da equipe (21/11, 18572103133).
    const citados = produtosExatos(texto);
    const tem = citados.filter((i) => cardapio.disponivel(i));
    const emFalta = [...citados.filter((x) => !cardapio.disponivel(x)), esgotadoCitado(texto)].filter(Boolean)
      .filter((i, k, todos) => todos.findIndex((o) => o.id === i.id) === k);
    for (const i of emFalta) partes.push(t(lang, 'guiado_sem_estoque', { produto: nome(i, lang) }));
    if (tem.length || (!citados.length && !emFalta.length)) {
      const produtos = tem.length ? `, ${tem.map((i) => `*${nome(i, lang)}*`).join(', ')}` : '';
      const linkSite = require('../services/site-link').url();
      partes.push(linkSite ? t(lang, 'guiado_temos_sim_site', { produtos, link: linkSite }) : t(lang, 'guiado_temos_sim', { produtos }));
    }
    log.info({ evt: 'guiado', pergunta: 'vende', produtos: citados.map((i) => i.id) }, '"vocês vendem...?" respondido pelo cardápio');
  } else if (leitura.pergunta === 'outra' &&
      (plano.soLata || require('../services/saudacao').ehSoSaudacao(texto))) {
    // "2 litros ?" já ouviu "só lata"; "Olá boa noite!!" marcada como pergunta
    // recebe o "Olá!" logo abaixo. Nenhuma das duas vai para a equipe (05/12).
    log.info({ evt: 'guiado', motivo: 'pergunta_respondida_pelo_cardapio' }, 'pergunta "outra" já respondida (só lata ou saudação)');
  } else if (leitura.pergunta === 'outra' && !String(texto || '').includes('?') &&
      (plano.semEstoque?.size || plano.ambiguos.length || resultado.carrinhoMudou)) {
    // "brigadeiro" sozinho (22/11): a leitora não vê o que está fora de venda e
    // marcou pergunta; o "sem estoque" (ou o "qual?") já responde. Sem equipe.
    log.info({ evt: 'guiado', motivo: 'pergunta_respondida_pelo_cardapio' }, 'pergunta "outra" já respondida pelo cardápio');
  } else if (leitura.pergunta && !(leitura.pergunta === 'cartao' && leitura.pagamento === 'cartao')) {
    partes.push(await responderPergunta(sess, leitura.pergunta, texto, leitura));
  }

  // A próxima pergunta: primeiro o que ficou em aberto nesta mensagem, depois
  // a etapa seguinte do pedido — sempre do sistema, nunca inventada.
  let proxima = null;
  if (plano.ambiguos.length) proxima = perguntaDeAmbiguidade(sess, plano.ambiguos[0]);
  else if (plano.preparos.length) proxima = perguntaDePreparo(sess, plano.preparos[0]);
  else if (plano.alvos.length) proxima = perguntaDeAlvo(sess, plano.alvos[0]);
  else if (!resultado.sistemaRespondeu) proxima = tools.mensagemColeta(sess);
  // "Não aceitamos cartão. Pode ser cash ou Zelle?" já é a pergunta.
  if (respondeuCartao && proxima === t(lang, 'payment_method_ask')) proxima = null;

  if (resultado.sistemaRespondeu) {
    if (partes.length) await send(partes.join('\n\n'));
    estado(sess).ultimaPergunta = null;
    return;
  }

  // No resumo, mensagem que não muda o pedido ("sem troco", "ok") ouve só a
  // pergunta de confirmação — o resumo inteiro de novo é ruído.
  if (!proxima && resultado.estavaNoResumo && sess.state === 'CONFIRM' && !resultado.carrinhoMudou) {
    // "Tenho mais coisa para pedir" no resumo: o convite, não a mesma pergunta
    // (Daniela, 30/09). Os itens que vierem depois entram como sempre.
    partes.push(t(lang, QUER_MAIS.test(norm(texto)) ? 'guiado_pode_mandar' : 'guiado_confirmar'));
    await send(partes.join('\n\n'));
    estado(sess).ultimaPergunta = 'resumo do pedido (sim para confirmar)';
    return;
  }

  if (!proxima && sess.cart.length && !plano.ambiguos.length && !respondeuCartao) {
    if (partes.length) await send(partes.join('\n\n'));
    // Tudo respondido: o resumo oficial, escrito pelo sistema.
    await require('../bot/handlers/order').mostrarResumo(sess, send);
    estado(sess).ultimaPergunta = 'resumo do pedido (sim para confirmar)';
    return;
  }

  // "Ola" no meio da conversa (01/12): cumprimenta e segue a etapa, em vez de
  // "Não entendi". Só quando a mensagem é só a saudação — com pedido junto, nada muda.
  if (!partes.length && require('../services/saudacao').ehSoSaudacao(texto)) {
    partes.push(t(lang, 'guiado_ola'));
    if (!proxima) partes.push(oQueVaiQuerer(lang));
  }
  if (proxima) partes.push(proxima);
  if (!partes.length) {
    // "ou escolha pelo menu digital" com o link do site, no lugar do "escreva
    // menu" (dono, 07/11). Com o site desligado, o texto de sempre.
    const linkSite = require('../services/site-link').url();
    if (ehPedidoDePergunta(texto)) {
      partes.push(t(lang, 'guiado_pode_perguntar'));
    } else if (require('../services/saudacao').ehSoIntencaoDePedido(texto)) {
      // "Quero fazer um pedido" sem lanche: convite, não "Não entendi" (14/11).
      partes.push(linkSite ? t(lang, 'guiado_pode_pedir_site', { link: linkSite }) : t(lang, 'guiado_pode_pedir'));
    } else if (sess.primeiraMensagem) {
      // Primeira mensagem que não dá para entender ("Oka", 01/12): a saudação
      // já foi, então "O que vai querer hoje?" em vez de "Não entendi".
      partes.push(oQueVaiQuerer(lang));
    } else {
      partes.push(linkSite ? t(lang, 'guiado_nao_entendi_site', { link: linkSite }) : t(lang, 'guiado_nao_entendi'));
    }
  }
  await send(partes.join('\n\n'));
  estado(sess).ultimaPergunta = proxima || null;
}

/**
 * Carrinho do catálogo recebido: o fluxo guiado segue daqui, com a pergunta
 * fixa. Antes quem perguntava era o agente antigo, em texto livre, e a
 * leitora não sabia o que tinha sido perguntado — o "Não" seguinte (teste de
 * 18/09) não foi entendido, e o estado ficava em MENU.
 */
async function aposCarrinho(sess, send) {
  const lang = sess.lang || 'pt';
  if (['LANGUAGE', 'MENU'].includes(sess.state)) sess.state = 'ORDER';
  const proxima = tools.mensagemColeta(sess);
  const texto = `${t(lang, 'guiado_anotei')}\n${require('../bot/handlers/order').summaryLines(sess.cart, lang)}` +
    `\n\n${t(lang, 'guiado_dica_recomecar')}` +
    (proxima ? `\n\n${proxima}` : '');
  await send(texto);
  anotar(sess.phone, { de: 'cliente', texto: '[carrinho do catálogo]',
    leitura: sess.cart.map((l) => `${l.qty}x ${l.productId || l.id}`).join(', ') });
  anotar(sess.phone, { de: 'bot', texto });
  estado(sess).ultimaPergunta = proxima || null;
  return true;
}

// ------------------------------------------------------------------ entrada

/**
 * Atende uma mensagem pelo fluxo guiado. Devolve false quando não conseguiu
 * ler — aí o agente de sempre assume.
 */
// ------------------------------------------------ conversa para o painel

// O log de conversas (aba Conversas do painel) gravava só o histórico do
// agente antigo; com o fluxo guiado ligado ele ficava vazio. Aqui fica o que o
// cliente disse, o que o bot respondeu e o que a leitura entendeu — que é o
// material para corrigir a leitura depois. Grava quando a sessão reinicia.
const transcricoes = new Map();
const MAX_LINHAS = 120;

function anotar(phone, linha) {
  if (!transcricoes.has(phone)) transcricoes.set(phone, []);
  const linhas = transcricoes.get(phone);
  if (linhas.length < MAX_LINHAS) linhas.push(linha);
}

function resumoDoPlano(plano) {
  const partes = plano.itens.map((i) => [
    `${i.quantidade}x ${i.item_id}`,
    ...i.remover.map((id) => `-${id}`),
    ...i.acrescentar.map((id) => `+${id}`),
    ...(i.ponto_bife ? [`~${i.ponto_bife}`] : []),
    ...(i.ponto_bacon ? [`~bacon_${i.ponto_bacon}`] : []),
    ...(i.maionese_a_parte ? ['~maionese_a_parte'] : []),
  ].join(' '));
  for (const c of plano.correcoes) partes.push(`${c.acao} ${c.linha?.id}${c.qtd != null ? ` ${c.qtd}` : ''}`);
  for (const a of plano.ambiguos) partes.push(`? ${a.opcoes.join('|')}`);
  return partes.join(', ');
}

// Gravações em fila: a periódica e a do fechamento nunca correm juntas (uma
// conversa não vira duas linhas). O id e o quanto já foi gravado ficam no
// próprio array — JSON.stringify de array ignora esses campos.
let filaDeGravacao = Promise.resolve();
function naFila(fn) {
  filaDeGravacao = filaDeGravacao.then(fn)
    .catch((err) => log.error({ evt: 'conversas_log', err }, 'falha ao registrar conversa do fluxo guiado'));
  return filaDeGravacao;
}

function fecharTranscricao(phone) {
  const linhas = transcricoes.get(phone);
  transcricoes.delete(phone);
  if (!linhas || !linhas.some((l) => l.de === 'cliente')) return;
  naFila(async () => {
    const db = require('../db/queries');
    if (!linhas.idNoBanco) return db.registrarConversa(phone, linhas);
    if (linhas.length !== linhas.gravadas) await db.salvarConversaParcial(linhas.idNoBanco, phone, linhas);
  });
}
session.aoReiniciar(fecharTranscricao);

/**
 * A cada 10 minutos grava as conversas em andamento que mudaram (dono, 18/09:
 * o painel só mostrava a conversa depois da sessão reiniciar, e um deploy
 * perdia o que estava só na memória). Conversa parada não gera escrita.
 */
const GRAVAR_A_CADA_MS = 10 * 60 * 1000;
function gravarEmAndamento() {
  for (const [phone, linhas] of transcricoes) {
    if (linhas.length === (linhas.gravadas || 0) || !linhas.some((l) => l.de === 'cliente')) continue;
    const ate = linhas.length;
    naFila(async () => {
      linhas.idNoBanco = await require('../db/queries').salvarConversaParcial(linhas.idNoBanco || null, phone, linhas.slice(0, ate));
      linhas.gravadas = ate;
    });
  }
  return filaDeGravacao;
}
setInterval(gravarEmAndamento, GRAVAR_A_CADA_MS).unref();

// "Mais 1 guaraná", "outro xtudao", "+1": pede outra unidade. "Com mais
// bacon" não — é acréscimo no mesmo lanche.
const PEDE_OUTRO = /\bmais\s+(?:\d+|um|uma|dois|duas|tres)\b|\boutr[oa]s?\b|\+\s*\d/;

const SO_RECLAMA = /^(?:(?:ta|esta|tah|isso|ai|mas|ainda|continua|ficou|deu)\s+)*(?:errad[oa]s?|nao (?:e|eh|era|foi) (?:isso|assim|isso ai)|nao (?:ta|esta) certo|nada a ver)\s*$/;

async function atender(sess, texto, send, opcoes = {}) {
  const linhaCliente = { de: 'cliente', texto: String(texto || '').trim() };
  const respostas = [];
  const enviar = async (msg) => {
    respostas.push(msg);
    return send(msg);
  };
  const atendido = await atenderSemAnotar(sess, texto, enviar, opcoes, linhaCliente);
  if (atendido) {
    anotar(sess.phone, linhaCliente);
    for (const r of respostas) anotar(sess.phone, { de: 'bot', texto: String(r || '').trim() });
  }
  return atendido;
}

async function atenderSemAnotar(sess, texto, send, { citada } = {}, linhaCliente = {}) {
  const g = estado(sess);
  const lang = sess.lang || 'pt';

  // R9: a mesma mensagem de novo não é pedido novo (Kiki, #154: "3x bacon"
  // repetido virou bacon extra nos três lanches).
  const fala = norm(texto);
  if (fala && fala === g.ultimaFala && sess.cart.length) {
    const proxima = tools.mensagemColeta(sess);
    await send(`${t(lang, 'guiado_ja_anotado')}\n${require('../bot/handlers/order').summaryLines(sess.cart, lang)}` +
      (proxima ? `\n\n${proxima}` : ''));
    return true;
  }

  // "Entrego em 8 wislow st Everett?" → "Sim" → a mesma pergunta de novo,
  // em loop (cliente real, 18/09 14h04): a leitora não tem campo para "sim, o
  // endereço salvo". A resposta curta é do código, como no agente antigo.
  if (sess.confirmandoEnderecoAnterior && sess.lastAddress && sess.lastCityId) {
    const cidade = delivery.getCityById(sess.lastCityId);
    const recusa = /^(?:nao|n|no|nope)\b|\boutr[oa] (?:endereco|lugar|casa)\b|\bnao (?:e|eh) (?:esse|essa|ai|la)\b/.test(fala);
    const aceita = !recusa && !/\d/.test(fala) &&
      /\b(?:sim|s|isso|pode|pode ser|esse|essa|mesmo|mesma|confirmo|correto|certo|ok|yes|si|claro|exato|isso mesmo)\b/.test(fala);
    if (aceita && cidade) {
      sess.orderType = 'delivery';
      sess.city = cidade;
      sess.address = sess.lastAddress;
      sess.confirmandoEnderecoAnterior = false;
      sess.enderecoAnteriorRecusado = false;
      log.info({ evt: 'guiado', motivo: 'endereco_salvo_confirmado' }, 'endereço salvo confirmado');
      const proxima = tools.mensagemColeta(sess);
      if (proxima) {
        await send(proxima);
        g.ultimaPergunta = proxima;
      } else {
        await require('../bot/handlers/order').mostrarResumo(sess, send);
        g.ultimaPergunta = 'resumo do pedido (sim para confirmar)';
      }
      return true;
    }
    if (recusa && !/\d/.test(fala)) {
      sess.confirmandoEnderecoAnterior = false;
      sess.enderecoAnteriorRecusado = true;
      const proxima = tools.mensagemColeta(sess);
      if (proxima) await send(proxima);
      g.ultimaPergunta = proxima || null;
      return true;
    }
    // Endereço novo escrito por extenso segue para a leitora.
  }

  // "Está errado" / "não é isso" sem dizer o quê (+1 781-502-2706, 18/09): a
  // leitora inventou uma alteração. Pergunta o que corrigir, sem mexer.
  if (sess.cart.length && SO_RECLAMA.test(fala)) {
    await send(t(lang, 'guiado_o_que_errado'));
    return true;
  }

  const lido = await leitor.ler(sess, texto, { citada });
  if (!lido.ok) return false;
  g.ultimaFala = fala;
  const leitura = lido.dados;

  if (leitura.cancelar && !leitura.itens.length) {
    session.clear(sess.phone);
    await send(t(lang, 'flow_cancelled'));
    return true;
  }

  const plano = validar(sess, leitura, texto, { citada });
  const entendeu = resumoDoPlano(plano);
  if (entendeu) linhaCliente.leitura = entendeu;
  const estavaNoResumo = sess.state === 'CONFIRM';
  const resultado = await aplicar(sess, plano, leitura, texto, send);
  resultado.estavaNoResumo = estavaNoResumo;
  log.info({
    evt: 'guiado',
    itens: plano.itens.map((i) => `${i.quantidade}x ${i.item_id}`),
    ambiguos: plano.ambiguos.length,
    avisos: plano.avisos.length,
    estado: sess.state,
  }, 'mensagem atendida pelo fluxo guiado');
  await responder(sess, resultado, plano, leitura, texto, send);
  return true;
}

module.exports = { ligado, atender, validar, aposCarrinho, _transcricoes: transcricoes, _gravarEmAndamento: gravarEmAndamento };
