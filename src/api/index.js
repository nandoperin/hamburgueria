const express = require('express');
const path = require('path');

const metaWebhook = require('./webhooks/meta');
const cardapio = require('./cardapio');
const fotos = require('./fotos');
const painel = require('./painel');
const pareamento = require('./pareamento');
const printerAgent = require('./printer-agent');
const pedir = require('./pedir');

const app = express();

// Railway entrega a conexão por um proxy conhecido. Confiar em um salto faz
// `req.ip` representar o cliente, para o limitador não tratar toda a loja como
// se fosse o mesmo endereço interno do proxy.
app.set('trust proxy', 1);

// Não anuncia "Express" em toda resposta: é uma pista a menos para quem varre.
app.disable('x-powered-by');

// O webhook precisa do body raw para validar assinatura — por isso é
// registrado antes de qualquer parser JSON global.
//
// Não há webhook de pagamento: Zelle não tem. O print do comprovante solta a
// comanda e a conferência é humana, depois, pelo !liberar do dono — ver
// docs/OPERACAO.md.
app.use(metaWebhook);
app.use(cardapio);
app.use(fotos);
app.use(painel);
app.use(pareamento);
app.use(printerAgent);
// Pedido pelo site (pointburgerjg.com). Desligado sem PEDIR_ATIVO — docs/PEDIDO-WEB.md.
app.use(pedir);

// O APK é público, mas não carrega credencial. Sem um código temporário criado
// pelo admin ele não acessa nem a fila. `no-store` evita celular instalar uma
// versão antiga depois de uma correção de segurança.
app.get('/downloads/PointBurger-Impressora.apk', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('X-Content-Type-Options', 'nosniff');
  res.type('application/vnd.android.package-archive');
  res.download(
    path.join(__dirname, '..', '..', 'public', 'downloads', 'PointBurger-Impressora.apk'),
    'PointBurger-Impressora.apk'
  );
});

/**
 * Imagens do cardápio e dos produtos, servidas do próprio repositório.
 *
 * `/img/cardapio` são as artes geradas por `npm run cardapio-img`; `/img/produtos`
 * são as fotos de cada item. Ficam no repo e vão juntas no deploy, então mudar
 * preço e mudar imagem é o mesmo commit — foto servida de outro lugar é foto
 * que envelhece sozinha.
 */
app.use(
  '/img',
  express.static(path.join(__dirname, '..', '..', 'assets'), { maxAge: '7d' })
);

/**
 * Endereço que o monitor externo consulta.
 *
 * Durante a fase de testes, confirma somente que o processo HTTP está de pé.
 * Não consulta banco, WhatsApp nem impressora: esses serviços podem estar
 * desligados sem fazer o Railway reprovar o deploy.
 */
app.get('/health', async (req, res) => {
  try {
    const saude = await require('../services/health').verificar();
    res.status(saude.ok ? 200 : 503).json(saude);
  } catch (err) {
    require('../log').error({ evt: 'saude', err }, 'falha ao apurar a saúde');
    res.status(503).json({ ok: false, falhas: ['desconhecida'] });
  }
});

function start() {
  const port = process.env.PORT || 3000;
  const server = app.listen(port, () => {
    require('../log').info({ evt: 'boot', porta: port }, `API ouvindo na porta ${port}`);
  });
  require('../services/printer-realtime').start(server);
  return server;
}

module.exports = { app, start };
