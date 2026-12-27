const express = require('express');
const fotos = require('../services/fotos');
const { limitar } = require('./limite');

/** Fotos dos pratos: públicas, como o cardápio. Só saem as que o painel guardou. */
const router = express.Router();

router.get('/fotos/:id/:versao/:arquivo', limitar({ nome: 'fotos', max: 600, janelaMs: 60 * 1000 }), async (req, res) => {
  const tamanho = /^([pg])\.jpg$/.exec(req.params.arquivo)?.[1];
  if (!tamanho) return res.status(404).end();
  try {
    const foto = await fotos.ler(req.params.id, tamanho, req.params.versao);
    if (!foto) return res.status(404).end();
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.set('X-Content-Type-Options', 'nosniff');
    res.type(fotos.TIPO).send(foto);
  } catch (err) {
    require('../log').error({ evt: 'fotos', err }, 'falha ao ler a foto do prato');
    res.status(503).end();
  }
});

module.exports = router;
