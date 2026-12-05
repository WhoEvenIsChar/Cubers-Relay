// Cubers relay server: one public room. Clients own their position; the server
// just relays state, assigns ids, validates input and rate-limits chat.
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { WebSocketServer } = require('ws');
const { checkChat, checkName } = require('./filter');

const PORT = process.env.PORT || 8080;
const MAX_PLAYERS = 60;
const MAP_SIZE = 5000;          // keep in sync with the client map size
const TICK_MS = 66;             // ~15 snapshots per second
const CHAT_MAX = 80;
const CHAT_MIN_GAP = 600;       // ms between chat messages

const players = new Map();      // id -> player
let nextId = 1;
let dirty = false;

// The game page itself (game.html) is served at /game so players always get the latest version.
let gameRaw = null, gameGz = null;
try { gameRaw = fs.readFileSync(path.join(__dirname, 'game.html')); gameGz = zlib.gzipSync(gameRaw, { level: 9 }); } catch (e) { console.log('game.html not found'); }

const musicCache = new Map();
function musicFile(name) {
  name = path.basename(String(name || ''));
  if (!/^[\w.-]+\.(mp3|ogg)$/i.test(name)) return null;
  if (!musicCache.has(name)) {
    try { musicCache.set(name, fs.readFileSync(path.join(__dirname, 'music', name))); } catch (e) { return null; }
  }
  return musicCache.get(name);
}

const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/game' && gameRaw) {
    const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    const h = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'Access-Control-Allow-Origin': '*', 'Vary': 'Accept-Encoding' };
    if (gz) h['Content-Encoding'] = 'gzip';
    res.writeHead(200, h);
    return res.end(gz ? gameGz : gameRaw);
  }
  // Music files in /music (supports Range requests so browsers can stream/seek)
  if (url.startsWith('/music/')) {
    const name = path.basename(url);
    const fp = path.join(__dirname, 'music', name);
    if (!/^[\w.-]+\.(mp3|ogg)$/i.test(name) || !fs.existsSync(fp)) { res.writeHead(404, { 'Access-Control-Allow-Origin': '*' }); return res.end('not found'); }
    const size = fs.statSync(fp).size, type = name.endsWith('.ogg') ? 'audio/ogg' : 'audio/mpeg';
    const base = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=3600', 'Access-Control-Allow-Origin': '*' };
    const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      let start = m[1] ? parseInt(m[1], 10) : Math.max(0, size - parseInt(m[2], 10));
      let end = m[1] && m[2] ? Math.min(parseInt(m[2], 10), size - 1) : size - 1;
      if (start > end || start >= size) { res.writeHead(416, { 'Content-Range': 'bytes */' + size }); return res.end(); }
      res.writeHead(206, { ...base, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
      return fs.createReadStream(fp, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...base, 'Content-Length': size });
    return fs.createReadStream(fp).pipe(res);
  }
  // Health check (Render pings this; also handy for waking the server up)
  res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify({ ok: true, game: 'cubers', players: players.size }));
});

const wss = new WebSocketServer({ server, maxPayload: 1024 });

const send = (ws, obj) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };
const broadcast = (obj, except) => {
  const s = JSON.stringify(obj);
  for (const p of players.values()) if (p.ws !== except && p.ws.readyState === 1) p.ws.send(s);
};

const cleanName = (n) => {
  n = String(n == null ? '' : n).replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 14);
  if (!n || checkName(n)) return 'Cuber' + Math.floor(1000 + Math.random() * 9000);   // empty or not allowed
  return n;
};
// If someone already has this name, add a number: Alice, Alice 2, Alice 3...
function uniqueName(base, exceptId) {
  const taken = new Set();
  for (const p of players.values()) if (p.id !== exceptId) taken.add(p.name.toLowerCase());
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; n < 1000; n++) {
    const suf = ' ' + n;
    const cand = base.slice(0, 14 - suf.length).trimEnd() + suf;
    if (!taken.has(cand.toLowerCase())) return cand;
  }
  return base;
}
const cleanColor = (c) => (/^#[0-9a-fA-F]{6}$/.test(c) ? c.toLowerCase() : '#ff836e');
const num = (v, lo, hi, d) => (typeof v === 'number' && isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
const pub = (p) => ({ id: p.id, name: p.name, base: p.base, color: p.color, x: p.x, y: p.y, f: p.f, m: p.m, h: p.h });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  let me = null;

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m.t !== 'string') return;

    // Files over the WebSocket itself, for networks that block normal web requests.
    if (m.t === 'getgame') {
      if (gameGz) ws.send(gameGz, { binary: true }, () => ws.close()); else ws.close();
      return;
    }
    if (m.t === 'getmusic') {
      const buf = musicFile(m.file);
      if (buf) ws.send(buf, { binary: true }, () => ws.close()); else ws.close();
      return;
    }

    if (m.t === 'join' && !me) {
      if (players.size >= MAX_PLAYERS) { send(ws, { t: 'full' }); ws.close(); return; }
      const base = cleanName(m.name);
      me = {
        id: nextId++, ws,
        base, name: uniqueName(base, 0), color: cleanColor(m.color), h: m.h ? 1 : 0,
        x: num(m.x, 0, MAP_SIZE, MAP_SIZE / 2), y: num(m.y, 0, MAP_SIZE, MAP_SIZE / 2),
        f: 1, m: 0, lastChat: 0
      };
      players.set(me.id, me);
      send(ws, { t: 'welcome', id: me.id, players: [...players.values()].map(pub) });
      broadcast({ t: 'join', p: pub(me) }, ws);
      return;
    }
    if (!me) return;

    if (m.t === 'pos') {
      me.x = num(m.x, 0, MAP_SIZE, me.x);
      me.y = num(m.y, 0, MAP_SIZE, me.y);
      me.f = m.f === -1 ? -1 : 1;
      me.m = m.m ? 1 : 0;
      dirty = true;
    } else if (m.t === 'chat') {
      const now = Date.now();
      if (now - me.lastChat < CHAT_MIN_GAP) return;
      const text = String(m.text == null ? '' : m.text).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, CHAT_MAX);
      if (!text) return;
      me.lastChat = now;
      const why = checkChat(text);
      if (why) { send(ws, { t: 'blocked', why }); return; }
      if (text === me.lastText && now - me.lastTextAt < 6000) return;   // no copy-paste spam
      me.lastText = text; me.lastTextAt = now;
      broadcast({ t: 'chat', id: me.id, name: me.name, text });
    } else if (m.t === 'look') {
      me.base = cleanName(m.name);
      me.name = uniqueName(me.base, me.id);
      me.color = cleanColor(m.color);
      broadcast({ t: 'look', id: me.id, name: me.name, base: me.base, color: me.color });
    } else if (m.t === 'hide') {      // hide/show my dot on everyone's minimap
      me.h = m.on ? 1 : 0;
      broadcast({ t: 'hide', id: me.id, on: me.h });
    }
  });

  ws.on('close', () => {
    if (me && players.delete(me.id)) broadcast({ t: 'leave', id: me.id });
  });
  ws.on('error', () => {});
});

// Position snapshots
setInterval(() => {
  if (!dirty) return;
  dirty = false;
  const p = [];
  for (const q of players.values()) p.push([q.id, Math.round(q.x), Math.round(q.y), q.f, q.m, q.h]);
  broadcast({ t: 'snap', p });
}, TICK_MS);

// Drop dead connections
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 25000);

server.listen(PORT, () => console.log('Cubers server listening on ' + PORT));
