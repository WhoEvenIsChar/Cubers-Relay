// Cubers relay server. Every map in /maps is an official room (its own server), and signed-in players can
// open their own servers on any map (listed publicly, joined with a code). Clients own their position; the
// server relays state inside a room, assigns ids, validates input and rate-limits chat.
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { WebSocketServer } = require('ws');
const { checkChat, checkName } = require('./filter');
const accounts = require('./accounts');

const PORT = process.env.PORT || 8080;
const MAX_PLAYERS = 60;
const TICK_MS = 66;             // ~15 snapshots per second
const CHAT_MAX = 80;
const CHAT_MIN_GAP = 600;       // ms between chat messages

let nextId = 1;

// ---- Maps: every .cubersmap in /maps (a zip made by the Cubers Map Builder) is a room ----------
function readZipEntry(buf, wanted) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('not a zip');
  const n = buf.readUInt16LE(e + 10); let p = buf.readUInt32LE(e + 16);
  for (let i = 0; i < n; i++) {
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), nl = buf.readUInt16LE(p + 28), xl = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), lo = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nl); p += 46 + nl + xl + cl;
    if (name !== wanted) continue;
    const ds = lo + 30 + buf.readUInt16LE(lo + 26) + buf.readUInt16LE(lo + 28), data = buf.subarray(ds, ds + csize);
    return method === 8 ? zlib.inflateRawSync(data) : data;
  }
  return null;
}
const maps = new Map();         // map id -> { id, title, creators, w, h, file }
const rooms = new Map();        // room id -> { id, mapId, w, h, players:Map, dirty, official, name, creator, code, max, emptySince }
let nextRoom = 1;
function loadMaps() {
  const dir = path.join(__dirname, 'maps');
  let names = []; try { names = fs.readdirSync(dir).filter(f => /\.cubersmap$/i.test(f)).sort(); } catch (e) {}
  for (const f of names) {
    try {
      const file = fs.readFileSync(path.join(dir, f)), man = JSON.parse(readZipEntry(file, 'map.json').toString('utf8'));
      const id = f.replace(/\.cubersmap$/i, '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
      const mp = { id, title: String(man.title || man.name || id).slice(0, 60), creators: (man.creators || []).map(String).slice(0, 8), w: man.width | 0 || 5000, h: man.height | 0 || 5000, file };
      maps.set(id, mp);
      rooms.set(id, { id, mapId: id, w: mp.w, h: mp.h, players: new Map(), dirty: false, official: true, max: MAX_PLAYERS });   // the official public server for this map
      console.log('map loaded:', id, '-', man.title, '(' + Math.round(file.length / 1024) + ' KB)');
    } catch (e) { console.log('could not load map', f, e.message); }
  }
  if (!maps.size) console.log('WARNING: no maps found in /maps');
}
loadMaps();
const totalPlayers = () => { let n = 0; for (const r of rooms.values()) n += r.players.size; return n; };
const privateRooms = () => [...rooms.values()].filter(r => !r.official);
// what the title screen shows: official maps + every player-made server (never the codes)
const lobby = () => ({
  maps: [...maps.values()].map(m => ({ id: m.id, title: m.title, creators: m.creators, players: rooms.get(m.id).players.size })),
  servers: privateRooms().map(r => ({ id: r.id, name: r.name, creator: r.creator, map: r.mapId, mapTitle: maps.get(r.mapId).title, players: r.players.size, max: r.max }))
});

// small per-IP rate limiter
const hits = new Map();
function hit(ip, key, limit, win) {
  const k = ip + '|' + key, now = Date.now(), a = (hits.get(k) || []).filter(t => now - t < win);
  if (a.length >= limit) { hits.set(k, a); return false; }
  a.push(now); hits.set(k, a); return true;
}
setInterval(() => { const now = Date.now(); for (const [k, a] of hits) if (!a.length || now - a[a.length - 1] > 120000) hits.delete(k); }, 60000);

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
  if ((url === '/game' || (url === '/' && /text\/html/.test(req.headers.accept || ''))) && gameRaw) {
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
  res.end(JSON.stringify({ ok: true, game: 'cubers', players: totalPlayers(), maps: [...rooms.values()].filter(r => r.official).map(r => ({ id: r.id, players: r.players.size })), servers: privateRooms().length }));
});

const wss = new WebSocketServer({ server, maxPayload: 1024 });

const send = (ws, obj) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };
const broadcast = (room, obj, except) => {
  const s = JSON.stringify(obj);
  for (const p of room.players.values()) if (p.ws !== except && p.ws.readyState === 1) p.ws.send(s);
};

const cleanName = (n) => {
  n = String(n == null ? '' : n).replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 14);
  if (!n || checkName(n)) return 'Cuber' + Math.floor(1000 + Math.random() * 9000);   // empty or not allowed
  return n;
};
// If someone already has this name, add a number: Alice, Alice 2, Alice 3...
function uniqueName(room, base, exceptId) {
  const taken = new Set();
  for (const p of room.players.values()) if (p.id !== exceptId) taken.add(p.name.toLowerCase());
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
// accessories only for these accounts (lowercase account name -> hat). This is where you hand out hats.
const HATS = { tunafishee: 'tophat' };
const given = new Set();            // accounts the admin handed a hat to (lasts until the relay restarts)
let hatParty = false;               // admin switch: everyone wears a hat
const hatOf = p => (p.hatOn !== false && (hatParty || HATS[p.acct] || given.has(p.acct))) ? (HATS[p.acct] || 'tophat') : '';
const syncHat = (p, room) => { const h = hatOf(p); if (h !== (p.hat || '')) { p.hat = h; broadcast(room, { t: 'hat', id: p.id, hat: h }); } };
// pets (a little follower, like Among Us): same idea as hats
const PETS = { tunafishee: 'mini' };
const givenPets = new Set();
const petOf = p => (p.petOn !== false && (PETS[p.acct] || givenPets.has(p.acct))) ? (PETS[p.acct] || 'mini') : '';
const syncPet = (p, room) => { const v = petOf(p); if (v !== (p.pet || '')) { p.pet = v; broadcast(room, { t: 'pet', id: p.id, pet: v }); } };
const pub = (p) => ({ pet: p.pet || undefined, fx: p.fx && Object.keys(p.fx).length ? p.fx : undefined, id: p.id, name: p.name, base: p.base, color: p.color, x: p.x, y: p.y, f: p.f, m: p.m, h: p.h, s: p.s || 0, hat: p.hat || undefined });

const str = (v, n = 80) => String(v == null ? '' : v).slice(0, n);
const ipOf = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
const cleanCode = (c) => (/^\S{4,20}$/.test(String(c == null ? '' : c)) ? String(c) : null);   // case matters
const cleanServerName = (n) => {
  n = String(n == null ? '' : n).replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24);
  return n.length >= 3 && !checkChat(n) ? n : null;
};

// admin-only commands typed in chat: /ban Name [reason], /unban Name, /kick Name
async function adminCmd(me, text) {
  const mt = /^\/(ban|unban|kick)\s+(.{3,30}?)(?:\s+--\s*(.*))?$/i.exec(text.trim());
  const say = (s) => send(me.ws, { t: 'sys', text: s, admin: true });
  if (!mt) return say('Try: /ban Name -- reason, /unban Name, or /kick Name');
  const cmd = mt[1].toLowerCase(), name = mt[2].trim(), key = name.toLowerCase();
  if (key === me.acct) return say('That is you!');
  const hits = [];
  for (const r of rooms.values()) for (const p of r.players.values()) if (p.acct === key) hits.push(p);
  if (cmd === 'kick') {
    if (!hits.length) return say(name + ' is not online.');
    for (const p of hits) { send(p.ws, { t: 'closed', why: 'kicked' }); try { p.ws.close(); } catch (e) {} }
    return say('Kicked ' + name + '.');
  }
  const r = await accounts.ban(me.token, name, cmd === 'ban', mt[3]);
  if (!r || !r.ok) return say(r && r.err === 'nouser' ? 'No account called ' + name + '.' : r && r.err === 'self' ? 'You cannot ban the admin.' : 'Could not do that right now.');
  if (cmd === 'ban') for (const p of hits) { send(p.ws, { t: 'closed', why: 'banned' }); try { p.ws.close(); } catch (e) {} }
  say((cmd === 'ban' ? 'Banned ' : 'Unbanned ') + r.name + '.');
}

// who is online (accounts only), for friends lists
function presence() {
  const on = new Map();
  for (const r of rooms.values()) for (const p of r.players.values()) if (p.acct) on.set(p.acct, r);
  return on;
}
async function friendList(token) {
  const r = await accounts.friends(token);
  if (!r || !r.ok) return { t: 'friends', ok: false, err: (r && r.err) || 'login' };
  const on = presence();
  const friends = (r.friends || []).map(name => {
    const room = on.get(String(name).toLowerCase());
    return room ? { name, online: true, room: room.id, where: room.official ? maps.get(room.mapId).title : room.name, official: room.official } : { name, online: false };
  });
  friends.sort((a, b) => (b.online - a.online) || a.name.localeCompare(b.name));
  return { t: 'friends', ok: true, friends, incoming: r.incoming || [], outgoing: r.outgoing || [] };
}

function closeRoom(room, why) {
  for (const p of room.players.values()) { send(p.ws, { t: 'closed', why }); try { p.ws.close(); } catch (e) {} }
  rooms.delete(room.id);
}

wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  const ip = ipOf(req);
  let me = null, room = null, joining = false;

  ws.on('message', async (raw) => {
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
    if (m.t === 'maps') { send(ws, { t: 'maps', ...lobby() }); return; }       // the lists shown on the title screen
    if (m.t === 'getmap') {        // a whole .cubersmap file, sent over the socket
      const mp = maps.get(String(m.id || ''));
      if (mp) ws.send(mp.file, { binary: true }, () => ws.close()); else ws.close();
      return;
    }

    // ---- accounts (username + passcode; the database checks them) ----
    if (m.t === 'auth') {
      const op = str(m.op, 12);
      if (!hit(ip, 'auth', op === 'verify' || op === 'logout' ? 40 : (+process.env.AUTH_LIMIT || 12), 60000)) return send(ws, { t: 'auth', op, ok: false, err: 'slow' });
      let r;
      if (op === 'signup') {
        const n = str(m.name, 30).replace(/\s+/g, ' ').trim();
        r = (!n || checkName(n)) ? { ok: false, err: 'name' } : !hit(ip, 'signup', +process.env.SIGNUP_LIMIT || 10, 3600000) ? { ok: false, err: 'slow' } : await accounts.signup(n, str(m.pass, 64), cleanColor(m.color));
      } else if (op === 'login') r = await accounts.login(str(m.name, 30), str(m.pass, 64));
      else if (op === 'verify') r = await accounts.verify(str(m.token));
      else if (op === 'logout') r = await accounts.logout(str(m.token));
      else if (op === 'passwd') r = await accounts.changePass(str(m.token), str(m.old, 64), str(m.new, 64));
      else if (op === 'color') r = await accounts.setColor(str(m.token), cleanColor(m.color));
      else return;
      const out = { t: 'auth', op, ok: !!(r && r.ok) };
      if (r && r.err) out.err = r.err;
      if (r && r.ok) { if (r.name) out.name = r.name; if (r.color) out.color = r.color; if (r.token) out.token = r.token; if (r.admin) out.admin = true; }
      send(ws, out);
      return;
    }
    if (m.t === 'friends') {
      if (!hit(ip, 'friends', 40, 60000)) return send(ws, { t: 'friends', ok: false, err: 'slow' });
      const token = str(m.token), op = str(m.op, 10), name = str(m.name, 30);
      let r = { ok: true };
      if (op === 'add') r = await accounts.friendRequest(token, name);
      else if (op === 'accept') r = await accounts.friendRespond(token, name, true);
      else if (op === 'decline') r = await accounts.friendRespond(token, name, false);
      else if (op === 'remove') r = await accounts.friendRemove(token, name);
      const list = await friendList(token);
      if (op === 'add' && r) { list.result = r.ok ? (r.state || 'sent') : (r.err || 'no'); }
      send(ws, list);
      return;
    }
    // ---- player-made servers ----
    if (m.t === 'findcode') {      // "I have a code": which server does it open?
      if (!hit(ip, 'code', +process.env.CODE_LIMIT || 10, 60000)) return send(ws, { t: 'badcode', slow: true });
      const code = String(m.code == null ? '' : m.code).slice(0, 20);
      const r = privateRooms().find(x => x.code === code);
      return send(ws, r ? { t: 'found', id: r.id, map: r.mapId, name: r.name } : { t: 'badcode' });
    }
    if (m.t === 'mkserver') {
      if (!hit(ip, 'mk', 6, 60000)) return send(ws, { t: 'made', ok: false, err: 'slow' });
      const v = await accounts.verify(str(m.token));
      if (!v || !v.ok) return send(ws, { t: 'made', ok: false, err: 'login' });
      const name = cleanServerName(m.name), code = cleanCode(m.code), mp = maps.get(str(m.map, 40));
      if (!name) return send(ws, { t: 'made', ok: false, err: 'name' });
      if (!code) return send(ws, { t: 'made', ok: false, err: 'code' });
      if (!mp) return send(ws, { t: 'made', ok: false, err: 'map' });
      const mine = privateRooms().find(r => r.creator.toLowerCase() === v.name.toLowerCase());
      if (mine) return send(ws, { t: 'made', ok: false, err: 'have', id: mine.id, name: mine.name });
      if (privateRooms().length >= 80) return send(ws, { t: 'made', ok: false, err: 'full' });
      if (privateRooms().some(r => r.code === code)) return send(ws, { t: 'made', ok: false, err: 'used' });   // every code opens exactly one server
      const max = Math.max(2, Math.min(40, parseInt(m.max, 10) || 20));
      const id = 'p' + (nextRoom++).toString(36);
      rooms.set(id, { id, mapId: mp.id, w: mp.w, h: mp.h, players: new Map(), dirty: false, official: false, name, creator: v.name, code, max, emptySince: Date.now(), bans: new Set() });
      send(ws, { t: 'made', ok: true, id });
      return;
    }

    if (m.t === 'join' && !me && !joining) {
      joining = true;
      try {
        const r = rooms.get(str(m.room || m.map, 40));
        if (!r) { send(ws, { t: 'nomap' }); ws.close(); return; }
        let acct = null;
        const v = await accounts.verify(str(m.token));
        if (v && v.ok) acct = v;
        else { send(ws, v && v.err === 'banned' ? { t: 'closed', why: 'banned' } : { t: 'login' }); ws.close(); return; }   // an account is needed to play
        if (!r.official) {                                  // a player-made server: the code (case matters) lets you in; its creator walks right in
          const creator = acct && acct.name.toLowerCase() === r.creator.toLowerCase();
          if (!creator && !acct.admin) {                   // admins walk into any player server, no code needed
            if (!hit(ip, 'code', +process.env.CODE_LIMIT || 10, 60000)) { send(ws, { t: 'badcode', slow: true }); ws.close(); return; }
            if (String(m.code == null ? '' : m.code) !== r.code) { send(ws, { t: 'badcode' }); ws.close(); return; }
          }
        }
        if (!acct.admin && r.bans && r.bans.has(acct.name.toLowerCase())) { send(ws, { t: 'closed', why: 'roombanned' }); ws.close(); return; }
        if (!acct.admin && r.players.size >= r.max) { send(ws, { t: 'full' }); ws.close(); return; }
        const base = acct.name;
        if (ws.readyState !== 1) return;
        const acctKey = acct.name.toLowerCase();
        if (acctKey) for (const o of rooms.values()) for (const p of o.players.values()) if (p.acct === acctKey) { send(p.ws, { t: 'closed', why: 'other' }); o.players.delete(p.id); broadcast(o, { t: 'leave', id: p.id }); try { p.ws.close(); } catch (e) {} }   // one session per account; the old one leaves the room right away
        room = r; room.emptySince = 0;
        me = {
          id: nextId++, ws, acct: acctKey, locked: true, admin: !!acct.admin, token: str(m.token),
          base, name: base, color: cleanColor(m.color), h: m.h ? 1 : 0,
          x: num(m.x, 0, room.w, room.w / 2), y: num(m.y, 0, room.h, room.h / 2),
          f: 1, m: 0, s: 0, hat: '', pet: '', hatOn: m.hatoff == null ? !HATS[acctKey] : !m.hatoff, petOn: m.petoff == null ? !PETS[acctKey] : !m.petoff, lastChat: 0, lastMove: Date.now(), lx: 0, ly: 0, legacy: true, idleMs: SIT_MIN + Math.random() * (SIT_MAX - SIT_MIN)
        };
        me.lx = me.x; me.ly = me.y;
        me.hat = hatOf(me); me.pet = petOf(me);
        room.players.set(me.id, me);
        const owner = !room.official && acctKey && acctKey === room.creator.toLowerCase();
        send(ws, { t: 'welcome', id: me.id, map: room.mapId, room: room.id, official: room.official, serverName: room.name || null, creator: room.creator || null, owner: !!owner, code: owner ? room.code : undefined, bans: owner ? [...room.bans] : undefined, acct: acct.name, admin: !!acct.admin, party: hatParty, hatOn: me.hatOn, petOn: me.petOn, players: [...room.players.values()].map(pub) });
        broadcast(room, { t: 'join', p: pub(me) }, ws);
      } finally { joining = false; }
      return;
    }
    if (!me) return;

    if (m.t === 'pos') {
      me.x = num(m.x, 0, room.w, me.x);
      me.y = num(m.y, 0, room.h, me.y);
      const moved = Math.abs(me.x - me.lx) > 1 || Math.abs(me.y - me.ly) > 1 || !!m.m;
      me.lx = me.x; me.ly = me.y;
      me.f = m.f === -1 ? -1 : 1;
      me.m = m.m ? 1 : 0;
      if ('s' in m) { me.s = m.s && !me.m ? 1 : 0; me.legacy = false; me.lastMove = Date.now(); }   // current game: it decides when to sit itself
      else { me.legacy = true; if (moved) { me.lastMove = Date.now(); me.s = 0; } }                 // older game (or a tab left open): the server notices standing still
      room.dirty = true;
    } else if (m.t === 'admin') {
      if (!me.admin) return;
      if (/^(fx|tp|freeze|announce)$/.test(String(m.cmd))) {                     // fun tools (admin tab)
        const say = s => send(ws, { t: 'sys', text: s, admin: true }), c = String(m.cmd), who = String(m.name || '').trim().toLowerCase().slice(0, 30);
        if (c === 'announce') {
          const text = String(m.text || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 140); if (!text) return;
          for (const r of rooms.values()) broadcast(r, { t: 'announce', text });
          return say('Sent to everyone online.');
        }
        const everyone = who === 'everyone' || who === 'all';
        const hits = everyone ? [...room.players.values()].filter(p => p !== me) : [...room.players.values()].filter(p => p !== me && (p.acct === who || p.name.toLowerCase() === who));
        const itsMe = who === 'me' || who === me.acct || who === me.name.toLowerCase();
        if (itsMe && c === 'tp') return say(m.how === 'goto' ? 'You are already with yourself!' : 'That is you! Pick someone else.');
        const targets = itsMe ? [me] : hits;
        if (!targets.length) return say(who ? 'Nobody named ' + String(m.name).trim() + ' is in this room.' : 'Type a player name first, or everyone.');
        if (c === 'tp') {                                    // bring = them to you, goto = you to them
          if (m.how === 'goto') { const t0 = targets[0]; me.x = t0.x + 70; me.y = t0.y; room.dirty = true; send(ws, { t: 'tp', x: me.x, y: me.y }); return say('Went to ' + t0.name + '.'); }
          for (const p of targets) { p.x = me.x + (everyone ? (Math.random() - .5) * 400 : 70); p.y = me.y + (everyone ? (Math.random() - .5) * 200 : 0); room.dirty = true; send(p.ws, { t: 'tp', x: p.x, y: p.y }); }
          return say(everyone ? 'Brought everyone to you.' : 'Brought ' + targets[0].name + ' to you.');
        }
        if (c === 'freeze') { for (const p of targets) send(p.ws, { t: 'freeze', ms: 6000 }); return say('Froze ' + (everyone ? 'everyone' : targets[0].name) + ' for a few seconds.'); }
        const how = String(m.how);          // tiny normal giant rainbow spin hop reset
        for (const p of targets) {
          p.fx = p.fx || {};
          if (how === 'reset') p.fx = {};
          else if (how === 'tiny') p.fx.z = 0.5; else if (how === 'giant') p.fx.z = 2; else if (how === 'normal') delete p.fx.z;
          else if (how === 'rainbow' || how === 'spin' || how === 'hop') { const k = { rainbow: 'r', spin: 's', hop: 'h' }[how]; if (everyone || !p.fx[k]) p.fx[k] = 1; else delete p.fx[k]; }
          else return;
          broadcast(room, { t: 'fx', id: p.id, fx: p.fx });
        }
        return say('Done (' + how + ') on ' + (everyone ? 'everyone here' : targets[0].name) + '.');
      }
      if (/^(pet|givepet|takepet)$/.test(String(m.cmd))) {                          // pet tools (admin tab)
        const say = s => send(ws, { t: 'sys', text: s, admin: true }), c = String(m.cmd), key = String(m.name || '').trim().toLowerCase().slice(0, 30);
        if (c === 'pet') { me.petOn = !!m.on; syncPet(me, room); send(ws, { t: 'petstate', petOn: me.petOn }); return say(me.petOn ? 'Your pet is out.' : 'Your pet is resting.'); }
        if (key.length < 3) return;
        if (c === 'takepet' && PETS[key]) return say('That account always has a pet. Use the My pet switch for yours.');
        if (c === 'givepet') givenPets.add(key); else givenPets.delete(key);
        let here = false; for (const r of rooms.values()) for (const p of r.players.values()) if (p.acct === key) { here = true; syncPet(p, r); }
        return say(c === 'givepet' ? 'Gave ' + key + ' a pet.' + (here ? '' : ' (They are not online. It stays until the server restarts.)') : 'Took the pet from ' + key + '.');
      }
      if (/^(hat|givehat|takehat|party)$/.test(String(m.cmd))) {                    // hat tools (admin tab)
        const say = s => send(ws, { t: 'sys', text: s, admin: true }), c = String(m.cmd), key = String(m.name || '').trim().toLowerCase().slice(0, 30);
        if (c === 'hat') { me.hatOn = !!m.on; syncHat(me, room); send(ws, { t: 'hatstate', hatOn: me.hatOn, party: hatParty }); return say(me.hatOn ? 'Your hat is on.' : 'Your hat is off.'); }
        if (c === 'party') {
          hatParty = !!m.on;
          for (const r of rooms.values()) for (const p of r.players.values()) syncHat(p, r);
          for (const r of rooms.values()) broadcast(r, { t: 'hatstate', party: hatParty });
          return say(hatParty ? 'Hat party! Everybody has a hat.' : 'Hat party is over.');
        }
        if (key.length < 3) return;
        if (c === 'takehat' && HATS[key]) return say('That account always has a hat. Use the My hat switch for yours.');
        if (c === 'givehat') given.add(key); else given.delete(key);
        let here = false; for (const r of rooms.values()) for (const p of r.players.values()) if (p.acct === key) { here = true; syncHat(p, r); }
        return say(c === 'givehat' ? 'Gave ' + key + ' a hat.' + (here ? '' : ' (They are not online. It stays until the server restarts.)') : 'Took the hat from ' + key + '.');
      }
      const cmd = String(m.cmd), name = String(m.name || '').slice(0, 30), why = String(m.reason || '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 80);
      if (!/^(ban|unban|kick)$/.test(cmd)) return;
      await adminCmd(me, '/' + cmd + ' ' + name + (why ? ' -- ' + why : ''));
    } else if (m.t === 'chat') {
      if (me.admin && typeof m.text === 'string' && m.text[0] === '/') { await adminCmd(me, m.text); return; }
      const now = Date.now();
      if (now - me.lastChat < CHAT_MIN_GAP) return;
      const text = String(m.text == null ? '' : m.text).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, CHAT_MAX);
      if (!text) return;
      me.lastChat = now;
      me.recent = (me.recent || []).filter(r => now - r.at < 60000).slice(-5);
      const why = checkChat(text, me.recent.map(r => r.text));
      me.recent.push({ at: now, text });
      if (why) { send(ws, { t: 'blocked', why }); return; }
      if (text === me.lastText && now - me.lastTextAt < 6000) return;   // no copy-paste spam
      me.lastText = text; me.lastTextAt = now;
      broadcast(room, { t: 'chat', id: me.id, name: me.name, text });
    } else if (m.t === 'look') {
      me.color = cleanColor(m.color);
      broadcast(room, { t: 'look', id: me.id, name: me.name, base: me.base, color: me.color });
    } else if (m.t === 'hide') {      // hide/show my dot on everyone's minimap
      me.h = m.on ? 1 : 0;
      broadcast(room, { t: 'hide', id: me.id, on: me.h });
    } else if (m.t === 'own') {                              // the owner of a player-made server: kick / ban / unban, for that server only
      const owner = !room.official && me.acct && me.acct === room.creator.toLowerCase();
      if (!owner) return;
      const say = s => send(ws, { t: 'sys', text: s, admin: true }), key = String(m.name || '').trim().toLowerCase().slice(0, 30), cmd = String(m.cmd);
      if (!/^(kick|ban|unban)$/.test(cmd) || key.length < 3) return;
      if (key === me.acct) return say('That is you!');
      const hit = [...room.players.values()].find(p => p.acct === key);
      if (hit && hit.admin) return say('You cannot do that to the game admin.');
      if (cmd === 'unban') { const was = room.bans.delete(key); send(ws, { t: 'srvbans', bans: [...room.bans] }); return say(was ? 'Unbanned ' + key + ' from this server.' : key + ' was not banned here.'); }
      if (cmd === 'ban') { room.bans.add(key); send(ws, { t: 'srvbans', bans: [...room.bans] }); }
      if (hit) { send(hit.ws, { t: 'closed', why: cmd === 'ban' ? 'roombanned' : 'roomkicked' }); try { hit.ws.close(); } catch (e) {} }
      say(cmd === 'ban' ? 'Banned ' + key + ' from this server.' : hit ? 'Kicked ' + key + ' from this server.' : key + ' is not here.');
    } else if (m.t === 'setcode' || m.t === 'closeserver') {   // only the creator of a player-made server
      const owner = !room.official && me.acct && me.acct === room.creator.toLowerCase();
      if (!owner) return;
      if (m.t === 'closeserver') { closeRoom(room, 'creator'); return; }
      const c = cleanCode(m.code);
      if (!c) return send(ws, { t: 'codeset', ok: false, err: 'code' });
      if (privateRooms().some(r => r !== room && r.code === c)) return send(ws, { t: 'codeset', ok: false, err: 'used' });
      room.code = c; send(ws, { t: 'codeset', ok: true, code: c });
    }
  });

  ws.on('close', () => {
    if (me && room.players.delete(me.id)) {
      broadcast(room, { t: 'leave', id: me.id });
      if (!room.players.size && !room.official) room.emptySince = Date.now();
    }
  });
  ws.on('error', () => {});
});

// Position snapshots
const SIT_MIN = +process.env.SIT_MIN || 30000, SIT_MAX = +process.env.SIT_MAX || 45000;
setInterval(() => {                     // players on an older game (or whose tab is asleep) sit down when they stand still long enough
  const now = Date.now();
  for (const room of rooms.values()) for (const p of room.players.values())
    if (p.legacy && !p.s && !p.m && now - p.lastMove > p.idleMs) { p.s = 1; room.dirty = true; }
}, 1000);
setInterval(() => {
  for (const room of rooms.values()) {
    if (!room.dirty) continue;
    room.dirty = false;
    const p = [];
    for (const q of room.players.values()) p.push([q.id, Math.round(q.x), Math.round(q.y), q.f, q.m, q.h, q.s || 0]);
    broadcast(room, { t: 'snap', p });
  }
}, TICK_MS);

// Player-made servers close after 15 minutes with nobody in them
setInterval(() => {
  const now = Date.now();
  for (const r of [...rooms.values()]) if (!r.official && !r.players.size && r.emptySince && now - r.emptySince >= (+process.env.EMPTY_MS || 15 * 60000)) rooms.delete(r.id);
}, Math.min(20000, (+process.env.EMPTY_MS || 900000) / 2));

// Drop dead connections
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 25000);

// one bad message must never take everybody offline: log it and keep the server running
process.on('uncaughtException', e => console.log('uncaught:', e && e.stack || e));
process.on('unhandledRejection', e => console.log('unhandled:', e && e.stack || e));

server.listen(PORT, () => console.log('Cubers server listening on ' + PORT));
