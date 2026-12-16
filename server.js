// Servidor de sinalização + arquivos estáticos para o TelaCast.
// O vídeo NÃO passa por aqui: ele vai direto entre os dispositivos (WebRTC).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_PEERS_PER_ROOM = 6;
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

// Servidores STUN/TURN entregues ao cliente.
// Para funcionar atrás de qualquer rede (4G, CGNAT, empresas) configure um TURN:
//   TURN_URL=turn:seu.servidor:3478  TURN_USER=usuario  TURN_PASS=senha
function iceServers() {
  const list = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  if (process.env.TURN_URL) {
    list.push({
      urls: process.env.TURN_URL.split(',').map((s) => s.trim()),
      username: process.env.TURN_USER || '',
      credential: process.env.TURN_PASS || '',
    });
  }
  return list;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname === '/config') {
    res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ iceServers: iceServers() }));
    return;
  }

  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }

  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Não encontrado');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
});

// ---- Sinalização -----------------------------------------------------------
const rooms = new Map(); // roomId -> Map(peerId -> ws)

function send(ws, msg) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function leave(ws) {
  if (!ws.room) return;
  const room = rooms.get(ws.room);
  if (room) {
    room.delete(ws.id);
    for (const peer of room.values()) send(peer, { type: 'peer-left', id: ws.id });
    if (room.size === 0) rooms.delete(ws.room);
  }
  ws.room = null;
}

const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });

wss.on('connection', (ws) => {
  ws.id = crypto.randomUUID();
  ws.room = null;
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (msg.type === 'join') {
      const roomId = String(msg.room || '').trim().toLowerCase().slice(0, 64);
      if (!roomId) return send(ws, { type: 'error', message: 'Código de sala inválido.' });
      leave(ws);

      let room = rooms.get(roomId);
      if (!room) rooms.set(roomId, (room = new Map()));
      if (room.size >= MAX_PEERS_PER_ROOM) {
        return send(ws, { type: 'error', message: 'Sala cheia.' });
      }

      const others = [...room.keys()];
      room.set(ws.id, ws);
      ws.room = roomId;
      send(ws, { type: 'joined', id: ws.id, peers: others });
      for (const peer of room.values()) {
        if (peer !== ws) send(peer, { type: 'peer-joined', id: ws.id });
      }
      return;
    }

    if (msg.type === 'signal' && ws.room) {
      const target = rooms.get(ws.room)?.get(msg.to);
      if (target) send(target, { type: 'signal', from: ws.id, data: msg.data });
    }
  });

  ws.on('close', () => leave(ws));
  ws.on('error', () => leave(ws));
});

// Derruba conexões mortas (celular que perdeu o sinal, etc.)
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

server.listen(PORT, () => {
  console.log(`TelaCast rodando em http://localhost:${PORT}`);
});
