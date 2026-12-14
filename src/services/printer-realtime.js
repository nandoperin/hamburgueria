const crypto = require('crypto');
const { Client } = require('pg');
const { WebSocketServer, WebSocket } = require('ws');

const db = require('../db/queries');
const log = require('../log');
const printwatch = require('./printwatch');

const PATH = '/printer-agent/events';
const CHANNEL = 'printer_orders';
const clients = new Map();

let wss = null;
let heartbeat = null;
let listener = null;
let reconnectTimer = null;
let reconnectDelay = 1_000;
let stopping = false;
let pararAvisoAvulso = null;

function hash(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function bearer(req) {
  const match = String(req.headers.authorization || '')
    .match(/^Bearer ([A-Za-z0-9_-]{40,100})$/);
  return match?.[1] || null;
}

function reject(socket, status = 401, message = 'Unauthorized') {
  if (!socket.destroyed) {
    socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  }
}

function signal() {
  const message = JSON.stringify({ type: 'print' });
  for (const ws of clients.values()) {
    if (ws.readyState === WebSocket.OPEN) ws.send(message);
  }
}

// ------------------------------------------------ dormir com a loja fechada
//
// Dono, 13/12: das 13h às 17h30, com a loja fechada, o app caía e voltava a
// cada 1–2 minutos — o celular derruba a rede quando a tela apaga. Fechada há
// 30 minutos, o servidor manda o app dormir até 15 minutos antes de abrir;
// ele confere a cada 30 minutos (abrir mais cedo pelo painel) e, ao voltar,
// esvazia a fila antes de dormir de novo. Loja aberta: nada muda.
// O app antigo ignora esta mensagem: só reage a "print".
const DORME_APOS_FECHAR_MS = 30 * 60 * 1000;
const ACORDA_ANTES_MS = 15 * 60 * 1000;
let ultimaVezAberto = Date.now();
let vigiaHorario = null;

function horario(agora = Date.now()) {
  const schedule = require('./schedule');
  if (schedule.isOpen()) {
    ultimaVezAberto = agora;
    return { type: 'horario', dormir: false };
  }
  if (agora - ultimaVezAberto < DORME_APOS_FECHAR_MS) return { type: 'horario', dormir: false };
  const abre = schedule.proximaAbertura(new Date(agora));
  const acordarEm = abre ? abre.getTime() - ACORDA_ANTES_MS : null;
  if (!acordarEm || acordarEm <= agora) return { type: 'horario', dormir: false };
  return { type: 'horario', dormir: true, acordarEm };
}

/** Só manda quando é para dormir: aberta, a conversa com o app é a de sempre. */
function avisarHorario(ws, estado = horario()) {
  if (!estado.dormir || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify(estado));
}

function disconnectAll() {
  for (const ws of clients.values()) {
    try { ws.close(4001, 'revoked'); } catch { ws.terminate(); }
  }
  clients.clear();
}

function scheduleDatabaseReconnect(client) {
  if (stopping) return;
  if (listener === client) listener = null;
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectDatabase().catch(() => {});
  }, reconnectDelay);
  reconnectTimer.unref();
  reconnectDelay = Math.min(reconnectDelay * 2, 30_000);
}

async function connectDatabase() {
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    application_name: 'point-burger-printer-listener',
    keepAlive: true,
  });
  client.on('notification', (event) => {
    if (event.channel !== CHANNEL) return;
    log.info({ evt: 'impressao', pedido: Number(event.payload) || undefined },
      'aviso de nova comanda enviado ao Android');
    signal();
  });
  client.on('error', (err) => {
    log.warn({ evt: 'impressao', err }, 'conexao de avisos do PostgreSQL caiu');
    scheduleDatabaseReconnect(client);
  });
  client.on('end', () => scheduleDatabaseReconnect(client));

  try {
    await client.connect();
    await client.query(`LISTEN ${CHANNEL}`);
    listener = client;
    reconnectDelay = 1_000;
    log.info({ evt: 'boot' }, 'avisos instantaneos de impressao ativos');
  } catch (err) {
    log.warn({ evt: 'impressao', err }, 'nao foi possivel ouvir novos pedidos; tentando novamente');
    try { await client.end(); } catch { /* conexão incompleta */ }
    scheduleDatabaseReconnect(client);
  }
}

function start(server, { listenDatabase = true } = {}) {
  if (wss) return wss;
  stopping = false;

  wss = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });

  server.on('upgrade', async (req, socket, head) => {
    let pathname;
    try { pathname = new URL(req.url, 'https://localhost').pathname; } catch { return reject(socket, 400, 'Bad Request'); }
    if (pathname !== PATH) return reject(socket, 404, 'Not Found');

    const token = bearer(req);
    if (!token) return reject(socket);

    try {
      const device = await db.authenticatePrinterDevice(hash(token));
      if (!device) return reject(socket);
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req, device);
      });
    } catch (err) {
      log.error({ evt: 'impressao', err }, 'falha ao autenticar WebSocket da impressora');
      return reject(socket, 500, 'Internal Server Error');
    }
  });

  wss.on('connection', (ws, req, device) => {
    const previous = clients.get(device.id);
    if (previous && previous !== ws) previous.close(4000, 'replaced');
    clients.set(device.id, ws);
    ws.isAlive = true;
    printwatch.registrarPolling();
    ws.send(JSON.stringify({ type: 'ready' }));
    const estado = horario();
    // Fechada, o app passa só para conferir a cada 30 min: não enche o log.
    const nivel = estado.dormir ? 'debug' : 'info';
    log[nivel]({ evt: 'impressao', aparelho: device.id }, 'Android conectado em tempo real');
    avisarHorario(ws, estado);

    ws.on('pong', () => {
      ws.isAlive = true;
      printwatch.registrarPolling();
    });
    ws.on('close', () => {
      if (clients.get(device.id) === ws) clients.delete(device.id);
      log[horario().dormir ? 'debug' : 'info']({ evt: 'impressao', aparelho: device.id }, 'Android desconectado do tempo real');
    });
    ws.on('error', () => {});
  });

  heartbeat = setInterval(() => {
    for (const ws of clients.values()) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 25_000);
  heartbeat.unref();

  vigiaHorario = setInterval(() => {
    const estado = horario();
    for (const ws of clients.values()) avisarHorario(ws, estado);
  }, 60_000);
  vigiaHorario.unref();

  // Papel avulso (2ª via, relatório, aviso) não passa pelo banco: a fila em
  // memória avisa direto, e o Android busca na hora.
  pararAvisoAvulso = require('./printqueue').aoEnfileirar(signal);

  if (listenDatabase) connectDatabase().catch(() => {});
  return wss;
}

async function stop() {
  stopping = true;
  if (pararAvisoAvulso) pararAvisoAvulso();
  pararAvisoAvulso = null;
  disconnectAll();
  if (heartbeat) clearInterval(heartbeat);
  heartbeat = null;
  if (vigiaHorario) clearInterval(vigiaHorario);
  vigiaHorario = null;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (listener) {
    const current = listener;
    listener = null;
    try { await current.end(); } catch { /* encerramento */ }
  }
  if (wss) wss.close();
  wss = null;
}

module.exports = { start, stop, signal, disconnectAll, hash, PATH, horario, DORME_APOS_FECHAR_MS, ACORDA_ANTES_MS };
