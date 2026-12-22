'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { MODES } = require('./maps');
const { Room, RuleError } = require('./room');

const PORT = Number(process.env.PORT) || 3000;
const MAX_ROOMS = 5000;
const PUBLIC = path.join(__dirname, '..', 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.txt': 'text/plain' };

// ---------- static files, read once at startup ----------
const files = new Map();
(function load(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { load(full); continue; }
    const body = fs.readFileSync(full);
    const ext = path.extname(e.name);
    files.set('/' + path.relative(PUBLIC, full).split(path.sep).join('/'), {
      body, type: TYPES[ext] || 'application/octet-stream',
      gz: ext === '.woff2' ? null : zlib.gzipSync(body),
      etag: '"' + crypto.createHash('sha1').update(body).digest('base64url') + '"',
    });
  }
})(PUBLIC);

const server = http.createServer((req, res) => {
  let url;
  try { url = decodeURIComponent(req.url.split('?')[0]); } catch { url = '/'; }
  if (url === '/healthz') return res.end('ok');
  const f = files.get(url === '/' || /^\/r\/[A-Za-z0-9]{1,8}\/?$/.test(url) ? '/index.html' : url);
  if (!f || (req.method !== 'GET' && req.method !== 'HEAD')) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
  const h = {
    'Content-Type': f.type, ETag: f.etag, 'Cache-Control': f.type === 'font/woff2' ? 'public, max-age=604800' : 'no-cache',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', Vary: 'Accept-Encoding',
    'Content-Security-Policy': "default-src 'self'; connect-src 'self' ws: wss:; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
  };
  if (req.headers['if-none-match'] === f.etag) { res.writeHead(304, h); return res.end(); }
  const gz = f.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  if (gz) h['Content-Encoding'] = 'gzip';
  const body = gz ? f.gz : f.body;
  h['Content-Length'] = body.length;
  res.writeHead(200, h);
  res.end(req.method === 'HEAD' ? undefined : body);
});

// ---------- rooms ----------
const rooms = new Map();
const seats = new Map(); // token -> { room, player, socket }
const queue = []; // sockets waiting for a random opponent
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L

function newCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 5; i++) c += ALPHABET[crypto.randomInt(ALPHABET.length)];
    if (!rooms.has(c)) return c;
  }
}

function createRoom(opts) {
  if (rooms.size >= MAX_ROOMS) throw new RuleError('The server is full. Try again in a few minutes.');
  const room = new Room(newCode(), {
    ...opts,
    onChange: broadcast,
    onEmpty: (r) => { rooms.delete(r.code); for (const [t, s] of seats) if (s.room === r) seats.delete(t); },
  });
  rooms.set(room.code, room);
  return room;
}

const send = (ws, msg) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); };

function broadcast(room) {
  for (const p of room.players) {
    const seat = seats.get(p.token);
    if (seat?.socket) send(seat.socket, { t: 'state', state: room.view(p) });
  }
}

function seatIn(ws, room, name) {
  const player = room.addPlayer(name);
  ws.seat = { room, player, socket: ws };
  seats.set(player.token, ws.seat);
  send(ws, { t: 'joined', token: player.token, code: room.code });
  broadcast(room);
}

function leaveSeat(ws) {
  const s = ws.seat;
  if (!s) return;
  ws.seat = null;
  s.socket = null;
  seats.delete(s.player.token);
  s.room.leave(s.player);
}

function unqueue(ws) {
  const i = queue.findIndex((q) => q.ws === ws);
  if (i >= 0) queue.splice(i, 1);
}

const actions = {
  ping: (ws, m) => send(ws, { t: 'pong', c: m.c, now: Date.now() }),

  resume(ws, m) {
    const s = seats.get(String(m.token));
    if (!s) return send(ws, { t: 'gone' });
    if (ws.seat && ws.seat !== s) leaveSeat(ws);
    if (s.socket && s.socket !== ws) { const old = s.socket; old.seat = null; send(old, { t: 'replaced' }); old.close(); }
    s.socket = ws;
    ws.seat = s;
    send(ws, { t: 'joined', token: s.player.token, code: s.room.code });
    s.room.reconnect(s.player);
  },

  create(ws, m) {
    unqueue(ws); leaveSeat(ws);
    seatIn(ws, createRoom({ settings: m.settings }), m.name);
  },

  join(ws, m) {
    const code = String(m.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const room = rooms.get(code);
    if (ws.seat && ws.seat.room === room && room) return;
    if (!room) {
      if (++ws.badCodes > 15) return ws.close();
      throw new RuleError('No room with that code. Check it with your opponent.');
    }
    if (room.players.length >= 2) throw new RuleError('That room already has two players.');
    if (room.phase !== 'lobby') throw new RuleError('That match has finished. Ask your opponent for a new room.');
    unqueue(ws); leaveSeat(ws);
    seatIn(ws, room, m.name);
  },

  queue(ws, m) {
    leaveSeat(ws); unqueue(ws);
    const mode = MODES.includes(m.mode) ? m.mode : 'any';
    const i = queue.findIndex((q) => q.ws.readyState === 1 && (q.mode === 'any' || mode === 'any' || q.mode === mode));
    if (i < 0) { queue.push({ ws, mode, name: m.name }); return send(ws, { t: 'queued', mode }); }
    const [other] = queue.splice(i, 1);
    const pickMode = other.mode !== 'any' ? other.mode : mode !== 'any' ? mode : 'modern';
    const room = createRoom({ settings: { mode: pickMode }, isPublic: true });
    seatIn(other.ws, room, other.name);
    seatIn(ws, room, m.name);
  },
  unqueue: (ws) => unqueue(ws),
  leave: (ws) => { unqueue(ws); leaveSeat(ws); },

  settings: inRoom((r, p, m) => r.updateSettings(p, m.settings)),
  ready: inRoom((r, p, m) => r.setReady(p, m.value)),
  start: inRoom((r, p) => r.start(p)),
  pick: inRoom((r, p, m) => r.pick(p, m.id)),
  ask: inRoom((r, p, m) => r.ask(p, m.text), true),
  answer: inRoom((r, p, m) => r.answer(p, m.text), true),
  startGuess: inRoom((r, p) => r.startGuess(p), true),
  guess: inRoom((r, p, m) => r.guess(p, m.id), true),
  again: inRoom((r, p) => r.playAgain(p)),
  lobby: inRoom((r, p) => r.toLobby(p)),
};

function inRoom(fn, checkSeq) {
  return (ws, m) => {
    if (!ws.seat) throw new RuleError('You are not in a room.');
    // A message written for an earlier phase must not act on the current one.
    if (checkSeq && m.seq !== ws.seat.room.seq) throw new RuleError('Too late, the match has moved on.');
    fn(ws.seat.room, ws.seat.player, m);
  };
}

function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) for (const a of list) if (a.family === 'IPv4' && !a.internal) return `http://${a.address}:${PORT}`;
  return null;
}

// ---------- sockets ----------
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 8 * 1024 });
wss.on('connection', (ws, req) => {
  ws.alive = true;
  ws.badCodes = 0;
  let tokens = 40;
  let last = Date.now();
  const local = /^(localhost|127\.|\[::1\])/.test(req.headers.host || '');
  send(ws, { t: 'welcome', now: Date.now(), lan: local ? lanAddress() : null });

  ws.on('message', (data) => {
    const now = Date.now();
    tokens = Math.min(40, tokens + ((now - last) / 1000) * 15);
    last = now;
    if (--tokens < 0) return ws.close(1008, 'Too many messages');
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (!m || typeof m !== 'object' || !Object.hasOwn(actions, m.t)) return;
    try { actions[m.t](ws, m); } catch (e) {
      if (!(e instanceof RuleError)) console.error(e);
      send(ws, { t: 'error', for: m.t, message: e instanceof RuleError ? e.message : 'Something went wrong on the server.' });
    }
  });
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', () => {});
  ws.on('close', () => {
    unqueue(ws);
    const s = ws.seat;
    if (s && s.socket === ws) { s.socket = null; s.room.disconnect(s.player); }
  });
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
}, 10_000).unref();

server.listen(PORT, () => {
  console.log(`\n  GeoWars is running\n\n  On this computer:   http://localhost:${PORT}`);
  const lan = lanAddress();
  if (lan) console.log(`  On the same Wi-Fi:  ${lan}`);
  console.log('');
});
