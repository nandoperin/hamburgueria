const express = require('express');
const crypto = require('crypto');

const log = require('../log');
const db = require('../db/queries');
const config = require('../services/config');
const datas = require('../services/datas');
const painel = require('../services/painel');
const pagina = require('./painel-page');
const { limitar } = require('./limite');

const router = express.Router();

/**
 * O painel do dono: cardápio, preços, entrega, horário e relatórios.
 *
 * ## O que ele NÃO toca
 *
 * Só os documentos de `config.DOCS` — `menu`, `promotions`, `ingredientes`,
 * `delivery` e `schedule`. Pagamento, `ADMIN_PHONE` e tokens não estão lá, e a
 * ausência é a defesa: quem editasse o destinatário do Zelle redirecionaria o
 * faturamento inteiro, com o bot entregando o dado novo educadamente para cada
 * cliente. Não há checagem de permissão para alguém afrouxar depois — a chave
 * simplesmente não existe.
 *
 * ## Autenticação
 *
 * Link de uso único pelo WhatsApp (`!painel`), que abre a página e queima. O
 * que a página usa depois vive só na memória do navegador. Ver
 * `services/painel.js`.
 */

/** Sem `PAINEL_SECRET`, a porta fecha — nunca abre. */
function exigirPainel(req, res) {
  if (painel.habilitado()) return true;
  log.error({ evt: 'painel' }, 'PAINEL_SECRET ausente — painel recusado');
  res.status(503).type('html').send(pagina.erro('Painel indisponível.'));
  return false;
}

// ------------------------------------------------------------------- página

router.get('/painel', limitar({ nome: 'painel-pagina', max: 60, janelaMs: 5 * 60 * 1000 }), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('X-Content-Type-Options', 'nosniff');
  if (!exigirPainel(req, res)) return;

  const aberto = await painel.abrir(req.query.t);

  if (!aberto.ok) {
    // A mesma tela para link expirado, já usado ou forjado: dizer qual é
    // ajudaria quem está tentando adivinhar, e não ajuda o dono — para ele a
    // saída é a mesma, pedir outro.
    log.warn({ evt: 'painel', motivo: aberto.motivo }, 'acesso ao painel recusado');
    return res
      .status(401)
      .type('html')
      .send(
        pagina.erro(
          'Este link não vale mais.',
          'Mande <b>!painel</b> no WhatsApp para receber um novo.'
        )
      );
  }

  const nonce = crypto.randomBytes(16).toString('base64');
  // Nada externo carrega: o painel e auto-suficiente, e o CSP e o cinto para o
  // caso de algum texto de config chegar com marcacao junto.
  res.set(
    'Content-Security-Policy',
    `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; ` +
      "connect-src 'self'; img-src 'self'; form-action 'none'; frame-ancestors 'none'"
  );
  res.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.set(
    'Set-Cookie',
    `__Host-painel_session=${encodeURIComponent(aberto.sessao)}; HttpOnly; Secure; ` +
      `SameSite=Strict; Path=/; Max-Age=${Math.floor(painel.SESSAO_TTL_MS / 1000)}`
  );
  res.type('html').send(pagina.render(aberto.minutos, nonce));
});

// ------------------------------------------------------ entrada de manutenção
//
// Senha + código do autenticador, sem WhatsApp (docs/MANUTENCAO_ACESSO.md).
// Deu certo: o mesmo link de uso único do `!painel`, e o GET acima faz o resto
// (cookie, sessão, página). Sem as variáveis, a rota não existe (404).

const manutencaoAcesso = require('../services/manutencao-acesso');

function cabecalhosManutencao(res) {
  res.set('Cache-Control', 'no-store');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'");
}

function semManutencao(res) {
  res.status(404).type('text').send('Not found');
}

const limiteManutencao = limitar({
  nome: 'painel-manutencao', max: 20, janelaMs: 15 * 60 * 1000,
  aoBloquear: (req, res) => {
    cabecalhosManutencao(res);
    res.status(429).type('html').send(pagina.manutencao('Muitas tentativas. Tente mais tarde.'));
  },
});

router.get('/painel/manutencao', limiteManutencao, (req, res) => {
  if (!manutencaoAcesso.habilitado()) return semManutencao(res);
  cabecalhosManutencao(res);
  res.type('html').send(pagina.manutencao());
});

router.post('/painel/manutencao', limiteManutencao, express.urlencoded({ extended: false, limit: '2kb' }), async (req, res) => {
  if (!manutencaoAcesso.habilitado()) return semManutencao(res);
  cabecalhosManutencao(res);
  if (req.get('Sec-Fetch-Site') === 'cross-site') {
    return res.status(403).type('html').send(pagina.manutencao('Senha ou código inválido.'));
  }

  const r = await manutencaoAcesso.entrar({ senha: req.body?.senha, codigo: req.body?.codigo,
    ip: require('./limite').ipDe(req), aparelho: cookie(req, '__Host-manutencao_aparelho') });
  if (r.ok) {
    const link = await painel.criarLink(manutencaoAcesso.telefone());
    if (link.ok) {
      // Cartão do aparelho: deixa entrar mesmo com o disjuntor geral fechado.
      res.set('Set-Cookie', `__Host-manutencao_aparelho=${r.aparelho}; HttpOnly; Secure; SameSite=Strict; ` +
        `Path=/; Max-Age=${Math.floor(r.aparelhoMs / 1000)}`);
      return res.redirect(303, `/painel?t=${new URL(link.url).searchParams.get('t')}`);
    }
    log.error({ evt: 'manutencao', motivo: link.motivo }, 'entrada de manutenção certa, mas o link não foi criado');
    return res.status(503).type('html').send(pagina.manutencao('Painel indisponível agora. Tente de novo.'));
  }
  const mensagem = r.motivo === 'travado' ? 'Muitas tentativas. Tente mais tarde.'
    : r.motivo === 'indisponivel' ? 'Painel indisponível agora. Tente de novo.'
      : 'Senha ou código inválido.';
  res.status(r.motivo === 'travado' ? 429 : r.motivo === 'indisponivel' ? 503 : 401)
    .type('html').send(pagina.manutencao(mensagem));
});

// --------------------------------------------------------------------- api

/** Toda rota de dados passa por aqui. */
function cookie(req, nome) {
  const prefixo = `${nome}=`;
  for (const parte of String(req.headers.cookie || '').split(';')) {
    const item = parte.trim();
    if (item.startsWith(prefixo)) {
      try { return decodeURIComponent(item.slice(prefixo.length)); } catch (_err) { return ''; }
    }
  }
  return '';
}

async function autenticar(req, res, next) {
  if (!painel.habilitado()) return res.status(503).json({ erro: 'painel_indisponivel' });

  const token = cookie(req, '__Host-painel_session');
  const sessao = await painel.conferirSessao(token);

  if (!sessao.ok) {
    res.set('Set-Cookie', '__Host-painel_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0');
    if (sessao.motivo === 'painel_indisponivel') {
      return res.status(503).json({ erro: 'painel_indisponivel' });
    }
    return res.status(401).json({ erro: 'sessao_invalida' });
  }

  req.painelPhone = sessao.phone;
  next();
}

const api = express.Router();
api.use(limitar({ nome: 'painel-api', max: 300, janelaMs: 60 * 1000 }));
api.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  res.set('X-Content-Type-Options', 'nosniff');
  if (req.method !== 'GET' && req.get('Sec-Fetch-Site') === 'cross-site') {
    return res.status(403).json({ erro: 'origem_recusada' });
  }
  next();
});
api.use(express.json({ limit: '512kb' }));
api.use(autenticar);

api.get('/config/:key', (req, res) => {
  try {
    res.json({ key: req.params.key, doc: config.get(req.params.key) });
  } catch (err) {
    res.status(404).json({ erro: 'documento_desconhecido' });
  }
});

api.post('/config/:key', async (req, res) => {
  const { key } = req.params;

  try {
    const salvo = await config.set(key, req.body?.doc, req.painelPhone);
    await avisarAdmins(key, req.painelPhone, salvo.anterior, salvo.doc);
    res.json({ ok: true, doc: config.get(key) });
  } catch (err) {
    // Erro de validação é do dono, e ele precisa ler o que está errado. Erro de
    // banco é nosso, e a mensagem crua não ajuda ninguém na tela.
    if (err.validacao) {
      return res.status(400).json({ erro: 'invalido', problemas: err.erros });
    }
    log.error({ evt: 'painel', doc: key, err }, 'falha ao salvar config');
    res.status(500).json({ erro: 'falha_ao_salvar' });
  }
});

// ------------------------------------------------------------- relatórios

const { TZ } = datas;

// O formato antigo (sem datas) segue aceito: uma página aberta antes da troca
// continua funcionando até o link vencer.
const PERIODOS = { hoje: 0, semana: 7, mes: 30, trimestre: 90 };

/**
 * O período pedido: `de` e `ate` em AAAA-MM-DD, no relógio da loja — "ontem"
 * é `de=ate=` a data de ontem. Sem datas, vale o `periodo` antigo ou hoje.
 */
function periodoDaConsulta(query) {
  if (query.de || query.ate) {
    const de = String(query.de || query.ate);
    return datas.intervaloDeDatas(de, String(query.ate || de));
  }
  const hoje = datas.dataLocal();
  const dias = PERIODOS[query.periodo] ?? 0;
  return datas.intervaloDeDatas(datas.somarDias(hoje, -dias), hoje);
}

api.get('/relatorio', async (req, res) => {
  const periodo = periodoDaConsulta(req.query);
  if (!periodo.ok) return res.status(400).json({ erro: 'periodo_invalido', motivo: periodo.motivo });
  const { inicio: de, fim: ate } = periodo;

  try {
    const [resumo, porDia, porCidade, porHora, clientes] = await Promise.all([
      db.getReport(de, ate),
      db.getRevenueByDay(de, ate, TZ),
      db.getReportByCity(de, ate),
      db.getReportByHour(de, ate, TZ),
      db.getReportClientes(de, ate),
    ]);

    res.json({ de: periodo.de, ate: periodo.ate, resumo, porDia, porCidade, porHora, clientes });
  } catch (err) {
    log.error({ evt: 'painel', err }, 'falha ao montar relatorio');
    res.status(500).json({ erro: 'falha_no_relatorio' });
  }
});

/** A aba "Deliverys": entregas do período, por cidade e uma a uma. */
api.get('/relatorio/entregas', async (req, res) => {
  const periodo = periodoDaConsulta(req.query);
  if (!periodo.ok) return res.status(400).json({ erro: 'periodo_invalido', motivo: periodo.motivo });

  try {
    const entregas = await db.getReportEntregas(periodo.inicio, periodo.fim);
    res.json({ de: periodo.de, ate: periodo.ate, ...entregas });
  } catch (err) {
    log.error({ evt: 'painel', err }, 'falha ao montar relatorio de entregas');
    res.status(500).json({ erro: 'falha_no_relatorio' });
  }
});

/** A aba "Conferência": Zelle do período, uma venda por linha. */
api.get('/relatorio/conferencia', async (req, res) => {
  const periodo = periodoDaConsulta(req.query);
  if (!periodo.ok) return res.status(400).json({ erro: 'periodo_invalido', motivo: periodo.motivo });

  try {
    const conferencia = await db.getReportZelle(periodo.inicio, periodo.fim);
    res.json({ de: periodo.de, ate: periodo.ate, ...conferencia });
  } catch (err) {
    log.error({ evt: 'painel', err }, 'falha ao montar conferencia de Zelle');
    res.status(500).json({ erro: 'falha_no_relatorio' });
  }
});

api.get('/conversas', async (req, res) => {
  try {
    res.json({ conversas: await db.getConversasRecentes() });
  } catch (err) {
    log.error({ evt: 'painel', err }, 'falha ao listar conversas');
    res.status(500).json({ erro: 'falha_ao_listar' });
  }
});

// Aba Backups: as tentativas dos últimos 7 dias (dono, 26/09).
api.get('/backups', async (req, res) => {
  try {
    res.json(await require('../services/backup').historico());
  } catch (err) {
    log.error({ evt: 'painel', err }, 'falha ao listar backups');
    res.status(500).json({ erro: 'falha_ao_listar' });
  }
});

api.get('/pedidos', async (req, res) => {
  try {
    res.json({ pedidos: await db.getRecentOrders(30) });
  } catch (err) {
    log.error({ evt: 'painel', err }, 'falha ao listar pedidos');
    res.status(500).json({ erro: 'falha_ao_listar' });
  }
});

// ------------------------------------------------- perguntas e respostas

/**
 * Perguntas que o bot responde sozinho (docs/PERGUNTAS.md, fase 2). O dono
 * escreve a pergunta e a resposta; a IA só escolhe qual foi feita, e o bot
 * manda a resposta do dono palavra por palavra.
 */
api.get('/perguntas', async (req, res) => {
  const perguntas = require('../services/perguntas');
  let pendentes = [];
  try { pendentes = await perguntas.pendentes(); } catch (_) { pendentes = []; }
  res.json({ lista: perguntas.lista(), pendentes, max: perguntas.MAX_PERGUNTAS });
});

api.post('/perguntas', async (req, res) => {
  const perguntas = require('../services/perguntas');
  const atual = perguntas.lista();
  const id = String(req.body?.id || '');
  const anterior = id ? atual.find((p) => p.id === id) : null;
  if (id && !anterior) return res.status(404).json({ erro: 'nao_encontrado' });
  if (!anterior && atual.length >= perguntas.MAX_PERGUNTAS) {
    return res.status(400).json({ erro: 'invalido', problemas: [`no máximo ${perguntas.MAX_PERGUNTAS} perguntas`] });
  }
  const montado = perguntas.montarItem(req.body || {}, anterior);
  if (!montado.ok) return res.status(400).json({ erro: 'invalido', problemas: montado.erros });
  const nova = anterior ? atual.map((p) => (p.id === id ? montado.item : p)) : [...atual, montado.item];
  try {
    const lista = await perguntas.salvar(nova, req.painelPhone);
    log.info({ evt: 'perguntas', id: montado.item.id, editada: Boolean(anterior), por: req.painelPhone }, 'pergunta salva pelo painel');
    // Veio de "Responder" (fase 3): sai da lista das sem resposta.
    if (typeof req.body?.dePendente === 'string') {
      try { await perguntas.removerPendente(req.body.dePendente); } catch (_) { /* a pergunta já está salva */ }
    }
    res.json({ ok: true, lista });
  } catch (err) {
    log.error({ evt: 'painel', err }, 'falha ao salvar pergunta');
    res.status(500).json({ erro: 'falha_ao_salvar' });
  }
});

// "Ignorar" uma pergunta sem resposta (fase 3): sai da lista, nada é cadastrado.
api.post('/perguntas/pendentes/ignorar', async (req, res) => {
  const em = typeof req.body?.em === 'string' ? req.body.em : '';
  if (!em) return res.status(400).json({ erro: 'invalido' });
  try {
    const tirou = await require('../services/perguntas').removerPendente(em);
    if (!tirou) return res.status(404).json({ erro: 'nao_encontrado' });
    res.json({ ok: true });
  } catch (err) {
    log.error({ evt: 'painel', err }, 'falha ao ignorar pergunta sem resposta');
    res.status(500).json({ erro: 'falha_ao_salvar' });
  }
});

api.delete('/perguntas/:id', async (req, res) => {
  const perguntas = require('../services/perguntas');
  const atual = perguntas.lista();
  const resto = atual.filter((p) => p.id !== req.params.id);
  if (resto.length === atual.length) return res.status(404).json({ erro: 'nao_encontrado' });
  try {
    res.json({ ok: true, lista: await perguntas.salvar(resto, req.painelPhone) });
  } catch (err) {
    log.error({ evt: 'painel', err }, 'falha ao apagar pergunta');
    res.status(500).json({ erro: 'falha_ao_salvar' });
  }
});

// ---------------------------------------------------- exemplos da leitora

/**
 * A base de exemplos corrigidos (ver `ai/exemplos.js`). O dono cola a mensagem
 * que foi lida errado, marca o que era certo, e o exemplo passa a ir junto
 * para a IA quando chegar mensagem parecida. Os do arquivo só aparecem — quem
 * os muda é o deploy.
 */
api.get('/exemplos', (req, res) => {
  const exemplos = require('../ai/exemplos');
  const cardapio = require('../services/cardapio');
  const doArquivo = exemplos.carregar().map((e) => ({ texto: e.texto, nota: e.nota || '' }));
  const produtos = cardapio.allItems().map((i) => ({
    id: i.id, nome: cardapio.nome(i, 'pt'), categoria: i.category?.id || '',
  }));
  res.json({ painel: exemplos.listaDoPainel(), arquivo: doArquivo, produtos });
});

api.post('/exemplos', async (req, res) => {
  const exemplos = require('../ai/exemplos');
  const montado = exemplos.montarDoPainel(req.body || {});
  if (!montado.ok) return res.status(400).json({ erro: 'invalido', problemas: montado.erros });
  try {
    const lista = await exemplos.salvarDoPainel([...exemplos.listaDoPainel(), montado.exemplo], req.painelPhone);
    log.info({ evt: 'exemplos', id: montado.exemplo.id, por: req.painelPhone }, 'exemplo novo pelo painel');
    res.json({ ok: true, painel: lista });
  } catch (err) {
    log.error({ evt: 'painel', err }, 'falha ao salvar exemplo');
    res.status(500).json({ erro: 'falha_ao_salvar' });
  }
});

api.delete('/exemplos/:id', async (req, res) => {
  const exemplos = require('../ai/exemplos');
  const atual = exemplos.listaDoPainel();
  const resto = atual.filter((e) => e.id !== req.params.id);
  if (resto.length === atual.length) return res.status(404).json({ erro: 'nao_encontrado' });
  try {
    res.json({ ok: true, painel: await exemplos.salvarDoPainel(resto, req.painelPhone) });
  } catch (err) {
    log.error({ evt: 'painel', err }, 'falha ao apagar exemplo');
    res.status(500).json({ erro: 'falha_ao_salvar' });
  }
});

/** "O que a IA entende hoje": uma leitura de teste, sem carrinho, para o dono corrigir. */
api.post('/exemplos/ler', async (req, res) => {
  const texto = String(req.body?.texto || '').trim().slice(0, 1000);
  if (!texto) return res.status(400).json({ erro: 'sem_texto' });
  const r = await require('../ai/leitor').ler({ lang: 'pt', cart: [], guiado: {} }, texto);
  if (!r.ok) return res.status(502).json({ erro: 'ia_indisponivel' });
  res.json({ itens: r.dados.itens, ambiguos: r.dados.ambiguos });
});

// -------------------------------------------------------- fotos dos pratos

api.get('/fotos', (req, res) => {
  res.json({ fotos: require('../services/fotos').todas() });
});

/** O arquivo vai cru. A foto vale na hora, sem o Salvar. */
api.post(
  '/fotos/:id',
  limitar({ nome: 'painel-fotos', max: 60, janelaMs: 10 * 60 * 1000 }),
  express.raw({ type: 'application/octet-stream', limit: '12mb' }),
  async (req, res) => {
    const fotos = require('../services/fotos');
    try {
      res.json({ ok: true, foto: await fotos.salvar(req.params.id, req.body) });
    } catch (err) {
      if (err instanceof fotos.FotoInvalida) return res.status(400).json({ erro: err.codigo });
      log.error({ evt: 'fotos', err }, 'falha ao salvar a foto do prato');
      res.status(500).json({ erro: 'falha_ao_salvar' });
    }
  }
);

api.delete('/fotos/:id', async (req, res) => {
  try {
    await require('../services/fotos').apagar(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    log.error({ evt: 'fotos', err }, 'falha ao apagar a foto do prato');
    res.status(500).json({ erro: 'falha_ao_salvar' });
  }
});

router.use('/painel/api', api);

// ------------------------------------------------------------------ aviso

/**
 * Toda mudança avisa no WhatsApp do dono.
 *
 * É o detector, não a tranca: não impede nada, faz aparecer. Se ele não mudou o
 * preço, descobre em segundos em vez de no fim do mês.
 *
 * A ressalva honesta, que o projeto irmão já documentou: um alarme entregue no
 * canal que o atacante controla não é alarme. Se for o próprio WhatsApp que
 * estiver comprometido, o aviso chega para quem fez. Contra isso o irmão usa o
 * papel — a impressora é um canal com dono diferente. Aqui ficou de fora por
 * ser mudança frequente, e comprovante repetido é o começo de ninguém mais ler
 * comprovante nenhum.
 */
async function avisarAdmins(key, phone, antes, depois) {
  const notify = require('../bot/notify');
  // Alteração feita pelo suporte técnico: nenhuma mensagem, nem para ele — o
  // bot manda pelo WhatsApp da loja, e o aviso apareceria no celular da loja
  // (docs/MANUTENCAO_ACESSO.md). Fica só no log.
  if (require('../services/suporte').ehSuporte(phone)) {
    log.info({ evt: 'manutencao', doc: key }, 'alteração do suporte pelo painel, sem aviso');
    return;
  }
  const admins = notify.admins();
  if (!admins.length) return;

  const texto = require('../texto');
  const quem = String(phone || '').slice(-4);
  // A comparação é do servidor. Não repetir nomes/chaves enviados pelo
  // navegador no alerta: até um admin legítimo pode colar conteúdo estranho.
  const mudou = JSON.stringify(antes) !== JSON.stringify(depois);
  const resumo = mudou
    ? 'O conteúdo foi alterado; a versão anterior ficou no histórico.'
    : 'O documento foi salvo sem diferença de conteúdo.';

  await Promise.allSettled(admins.map((admin) => notify.send(
      admin,
      texto.paraAdmin(
        `⚙️ *${key.toUpperCase()} ALTERADO PELO PAINEL*\n\n` +
          `${resumo}\n\n` +
          `_Por +...${quem}. Se não foi você, alguém entrou com o seu link._`
      )
    )));
}

module.exports = router;
