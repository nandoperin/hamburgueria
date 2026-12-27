/**
 * Foto dos produtos pelo painel (docs/LEVAR_FOTOS_PARA_O_PILOTO.md, 26/12/2026).
 *
 * Sobe a API de verdade numa porta livre; só o banco e a sessão são de mentira.
 */
process.env.DATABASE_URL = 'postgresql://fake';
process.env.PAINEL_SECRET = process.env.PAINEL_SECRET || 'segredo-de-teste-com-mais-de-32-caracteres';
const PROJECT = require('path').resolve(__dirname, '..');
const sharp = require('sharp');

const config = require(`${PROJECT}/src/services/config`);
const getReal = config.get;
const menu = JSON.parse(JSON.stringify(require('./fixtures/menu-producao.json')));
config.get = (chave) => (chave === 'menu' ? menu : getReal(chave));

const banco = new Map();
let quebrado = false;
const dbPath = require.resolve(`${PROJECT}/src/db/queries`);
require(dbPath);
const falso = {
  getFotos: async () => { if (quebrado) throw new Error('relation "item_fotos" does not exist'); return [...banco].map(([item_id, f]) => ({ item_id, versao: f.versao })); },
  getFoto: async (id, coluna) => banco.get(id)?.[coluna] || null,
  salvarFoto: async ({ itemId, ...f }) => { if (quebrado) throw new Error('relation "item_fotos" does not exist'); banco.set(itemId, f); },
  apagarFoto: async (id) => { banco.delete(id); },
};
require.cache[dbPath].exports = new Proxy(falso, { get: (o, k) => o[k] || (async () => null) });

const painel = require(`${PROJECT}/src/services/painel`);
let logado = true;
painel.habilitado = () => true;
painel.conferirSessao = async () => (logado ? { ok: true, phone: '15550000000' } : { ok: false, motivo: 'sessao_invalida' });

const fotos = require(`${PROJECT}/src/services/fotos`);
const { app } = require(`${PROJECT}/src/api`);

function checar(cond, msg) {
  if (!cond) throw new Error(msg);
  console.log(`\x1b[32m   OK: ${msg}\x1b[0m`);
}
const pintar = (w, h, cor, canais = 3) => sharp({ create: { width: w, height: h, channels: canais, background: cor } });

(async () => {
  const servidor = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  const base = `http://127.0.0.1:${servidor.address().port}`;
  const enviar = async (id, corpo, extra = {}) => {
    const r = await fetch(`${base}/painel/api/fotos/${id}`, { method: 'POST', body: corpo, headers: { 'Content-Type': 'application/octet-stream', ...extra } });
    return { status: r.status, ...(await r.json().catch(() => ({}))) };
  };
  const baixar = async (caminho) => { const r = await fetch(base + caminho); return { r, b: Buffer.from(await r.arrayBuffer()) }; };

  // Celular em pé: pixels deitados + "gire" nos metadados, e o local da foto.
  const emPe = await pintar(1600, 1200, '#c0392b').withExif({ IFD0: { Copyright: 'SEGREDO-GPS' } }).withMetadata({ orientation: 6 }).jpeg().toBuffer();
  const a = await enviar('x_tudo', emPe);
  checar(a.ok && /^\/fotos\/x_tudo\/[0-9a-f]{12}\/g\.jpg$/.test(a.foto.grande), 'JPG de celular aceito, com link próprio');
  const g = await baixar(a.foto.grande);
  const mg = await sharp(g.b).metadata();
  checar(mg.format === 'jpeg' && mg.width === 750 && mg.height === 1000, `foto em pé continua em pé e reduzida (${mg.width}x${mg.height})`);
  checar(!mg.exif && !g.b.includes('SEGREDO-GPS'), '   sem os metadados do celular');
  checar(/immutable/.test(g.r.headers.get('cache-control')) && g.r.headers.get('content-type').startsWith('image/jpeg'), '   servida como JPEG, guardável no navegador');
  const mp = await sharp((await baixar(a.foto.pequena)).b).metadata();
  checar(mp.width === 240 && mp.height === 240, 'miniatura 240x240');

  // PNG transparente fica branco; WebP vira JPEG.
  const png = await enviar('x_burger', await pintar(300, 300, { r: 0, g: 0, b: 0, alpha: 0 }, 4).png().toBuffer());
  const cor = (await sharp((await baixar(png.foto.grande)).b).stats()).channels.map((c) => Math.round(c.mean));
  checar(cor.every((c) => c >= 253), 'PNG transparente: fundo branco');
  const webp = await enviar('x_salada', await pintar(300, 200, '#00aa00').webp().toBuffer());
  checar((await sharp((await baixar(webp.foto.grande)).b).metadata()).format === 'jpeg', 'WEBP vira JPEG');

  // Recusas.
  checar((await enviar('x_tudo', Buffer.from('%PDF-1.7 isto não é foto nenhuma'))).erro === 'formato', 'PDF recusado');
  checar((await enviar('x_tudo', Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(500, 7)]))).erro === 'imagem_invalida', 'arquivo falso com começo de JPG recusado');
  checar((await enviar('x_tudo', Buffer.alloc(0))).status === 400, 'envio vazio recusado');
  checar((await enviar('x_tudo', Buffer.alloc(12 * 1024 * 1024 + 10, 1))).status === 413, 'mais de 12 MB recusado');
  checar((await enviar('nao_salvo', emPe)).erro === 'salve_antes', 'produto ainda não salvo: avisa para salvar antes');
  checar((await enviar('x_tudo', emPe, { 'Sec-Fetch-Site': 'cross-site' })).status === 403, 'envio vindo de outro site recusado');
  checar(banco.get('x_tudo').versao === a.foto.grande.split('/')[3], '   e a foto boa continua lá');

  // Sem sessão.
  logado = false;
  checar((await fetch(`${base}/painel/api/fotos`)).status === 401, 'lista sem sessão: 401');
  checar((await enviar('x_tudo', emPe)).status === 401, 'envio sem sessão: 401');
  checar((await fetch(`${base}/painel/api/fotos/x_tudo`, { method: 'DELETE' })).status === 401, 'remover sem sessão: 401');
  logado = true;

  // Trocar muda o endereço; o antigo e os inventados não respondem.
  const b = await enviar('x_tudo', await pintar(800, 600, '#0000ff').jpeg().toBuffer());
  checar(b.foto.grande !== a.foto.grande, 'trocar a foto muda o link');
  checar((await baixar(a.foto.grande)).r.status === 404 && (await baixar(`/fotos/x_tudo/${b.foto.grande.split('/')[3]}/x.jpg`)).r.status === 404, '   link antigo ou inventado: 404');

  // Reinício: carrega do banco.
  checar(await fotos.carregar() === 3 && fotos.doItem({ id: 'x_tudo' }).grande === b.foto.grande, 'depois de reiniciar, as fotos continuam');
  checar(fotos.doItem({ id: 'promo_x', baseItemId: 'x_tudo' }).grande === b.foto.grande, 'item da promoção usa a foto do produto de origem');

  // O cardápio do site: foto só em quem tem.
  const doSite = require(`${PROJECT}/src/services/pedidoweb`).cardapioPublico().categorias.flatMap((c) => c.itens);
  checar(doSite.find((i) => i.id === 'x_tudo').foto.pequena === b.foto.pequena, 'cardápio do site: produto com foto leva os links');
  const comFoto = new Set(['x_tudo', 'x_burger', 'x_salada']);
  checar(doSite.some((i) => !i.foto) && doSite.filter((i) => i.foto).every((i) => comFoto.has(i.id) || i.promocao), '   produto sem foto sai como antes');

  const lista = await (await fetch(`${base}/painel/api/fotos`)).json();
  checar(Object.keys(lista.fotos).length === 3, 'o painel lista as 3 fotos');
  checar((await (await fetch(`${base}/painel/api/fotos/x_tudo`, { method: 'DELETE' })).json()).ok && !banco.has('x_tudo') && (await baixar(b.foto.grande)).r.status === 404, 'remover apaga a foto e o link');

  // Código publicado sem a tabela: o bot segue, só a foto falha.
  quebrado = true;
  await fotos.carregar();
  checar((await enviar('x_tudo', emPe)).erro === 'falha_ao_salvar', 'sem a tabela no banco: erro no envio, sem derrubar nada');

  checar(require(`${PROJECT}/src/services/backup`).TABELAS.includes('item_fotos'), 'fotos entram no backup');
  servidor.close();
  console.log('\nfotostest: tudo certo');
  process.exit(0);
})().catch((e) => { console.error('\x1b[31mFALHOU:', e.message, '\x1b[0m'); process.exit(1); });
