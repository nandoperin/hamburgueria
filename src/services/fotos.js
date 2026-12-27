const crypto = require('crypto');
const sharp = require('sharp');
const log = require('../log');

/**
 * A foto de cada prato (23/12/2026).
 *
 * O dono envia pelo painel; aqui ela é conferida, girada, reduzida e guardada
 * no banco em dois tamanhos. O arquivo original e os metadados (local onde foi
 * tirada, aparelho) são descartados: a página é pública.
 *
 * Em memória fica só a versão de cada foto, para montar o endereço. Falha ao
 * carregar = nenhuma foto, e o cardápio segue como antes.
 */
const MAX_BYTES = 12 * 1024 * 1024;
const MAX_PIXELS = 60_000_000; // celular novo tira foto de 48 megapixels
const MAX_FOTOS = 200;
const TIPO = 'image/jpeg'; // o WhatsApp não aceita WebP como foto
let versoes = new Map();

class FotoInvalida extends Error {
  constructor(codigo) { super(codigo); this.codigo = codigo; }
}

const db = () => require('../db/queries');

async function carregar() {
  try {
    versoes = new Map((await db().getFotos()).map((f) => [f.item_id, f.versao]));
  } catch (err) {
    log.warn({ evt: 'fotos', err: err.message }, 'fotos dos pratos não carregaram');
  }
  return versoes.size;
}

/** JPG, PNG ou WebP pelos primeiros bytes: outro formato não chega ao decodificador. */
function formatoAceito(b) {
  if (b.length < 12) return false;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true;
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return true;
  return b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP';
}

/** Os dois tamanhos. `rotate()` aplica a posição do celular antes de ela ser descartada. */
async function reduzir(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new FotoInvalida('sem_arquivo');
  if (buffer.length > MAX_BYTES) throw new FotoInvalida('arquivo_grande');
  if (!formatoAceito(buffer)) throw new FotoInvalida('formato');
  try {
    const base = () => sharp(buffer, { limitInputPixels: MAX_PIXELS }).rotate().flatten({ background: '#ffffff' });
    const grande = await base().resize(1000, 1000, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 78, mozjpeg: true }).toBuffer();
    const pequena = await base().resize(240, 240, { fit: 'cover' }).jpeg({ quality: 74, mozjpeg: true }).toBuffer();
    return { grande, pequena };
  } catch (err) {
    throw new FotoInvalida(/pixel limit/i.test(err.message) ? 'arquivo_grande' : 'imagem_invalida');
  }
}

/** Todo id que ainda existe no cardápio; a foto dos outros pode sair. */
function idsDoCardapio() {
  return new Set((require('./config').get('menu').categories || []).flatMap((c) => (c.items || []).map((i) => i.id)));
}

async function salvar(itemId, buffer) {
  const ids = idsDoCardapio();
  if (!ids.has(itemId)) throw new FotoInvalida('salve_antes');
  if (!versoes.has(itemId) && versoes.size >= MAX_FOTOS) {
    for (const id of [...versoes.keys()].filter((v) => !ids.has(v))) await apagar(id);
    if (versoes.size >= MAX_FOTOS) throw new FotoInvalida('muitas_fotos');
  }
  const { grande, pequena } = await reduzir(buffer);
  const versao = crypto.createHash('sha256').update(grande).digest('hex').slice(0, 12);
  await db().salvarFoto({ itemId, versao, grande, pequena });
  versoes.set(itemId, versao);
  log.info({ evt: 'fotos', item: itemId, bytes: grande.length + pequena.length }, 'foto do prato salva');
  return urls(itemId);
}

async function apagar(itemId) {
  await db().apagarFoto(itemId);
  versoes.delete(itemId);
}

/** O item da promoção usa a foto do produto de origem. */
const idComFoto = (item) => [item?.id, item?.baseItemId].find((id) => id && versoes.has(id)) || null;

/** Endereços da foto, ou null. A versão muda junto com a foto: pode ficar guardada no navegador. */
function urls(itemId) {
  const versao = versoes.get(itemId);
  if (!versao) return null;
  const base = `/fotos/${encodeURIComponent(itemId)}/${versao}`;
  return { pequena: `${base}/p.jpg`, grande: `${base}/g.jpg` };
}

const doItem = (item) => urls(idComFoto(item));

const todas = () => Object.fromEntries([...versoes.keys()].map((id) => [id, urls(id)]));

async function ler(itemId, tamanho, versao) {
  if (versoes.get(itemId) !== versao) return null;
  return db().getFoto(itemId, tamanho === 'g' ? 'grande' : 'pequena');
}

/** Manda a foto no WhatsApp. false = não tem foto ou não saiu; quem chama responde em texto. */
async function enviar(phone, item, legenda) {
  const id = idComFoto(item);
  if (!id) return false;
  try {
    const buffer = await ler(id, 'g', versoes.get(id));
    if (!buffer) return false;
    return await require('../bot/notify').sendImage(phone, { buffer, mimetype: TIPO, caption: legenda }) === true;
  } catch (err) {
    log.warn({ evt: 'fotos', item: id, err: err.message }, 'foto do prato não foi enviada');
    return false;
  }
}

module.exports = {
  enviar,
  carregar, reduzir, salvar, apagar, doItem, todas, ler,
  tem: (item) => Boolean(idComFoto(item)), FotoInvalida, MAX_BYTES, MAX_FOTOS, TIPO,
};
