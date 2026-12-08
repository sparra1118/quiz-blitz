// Quiz Blitz — live quiz server.
// The host's browser sends a quiz, gets a PIN; teams join with the PIN.
// All timing and scoring happens here so every team is treated the same.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const PUBLIC = __dirname;
const SERVED = new Set(['/index.html', '/qrcode.js']); // only the website files are served
const READY_MS = 3000;          // "get ready" pause before answers open
const MAX_PLAYERS = 200;
const GAME_TTL_MS = 6 * 3600e3; // forget games idle this long

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };

const server = http.createServer((req, res) => {
  let url = decodeURIComponent((req.url || '/').split('?')[0]);
  if (url === '/healthz') { res.writeHead(200); return res.end('ok'); }
  if (url === '/' || !path.extname(url)) url = '/index.html';
  if (!SERVED.has(url)) { res.writeHead(404); return res.end('Not found'); }
  const file = path.join(PUBLIC, url);
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});

const io = new Server(server, { maxHttpBufferSize: 1e6, pingInterval: 10000, pingTimeout: 20000 });
const games = new Map(); // pin -> game
let latestPin = null; // the big screen at /screen follows the newest game

// ---------- helpers ----------
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁤﻿]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const token = () => crypto.randomBytes(16).toString('hex');
function newPin() {
  for (let i = 0; i < 1000; i++) { const p = String(100000 + crypto.randomInt(900000)); if (!games.has(p)) return p; }
  throw new Error('no pins');
}
function sanitizeQuiz(q) {
  const qs = (Array.isArray(q?.qs) ? q.qs : []).slice(0, 200).map(x => ({
    t: clean(x?.t, 120),
    a: [0, 1, 2, 3].map(j => clean(x?.a?.[j], 75)),
    c: [...new Set((Array.isArray(x?.c) ? x.c : [x?.c]).map(v => v | 0).filter(v => v >= 0 && v <= 3))],
    d: [5, 10, 20, 30, 60, 90, 120].includes(+x?.d) ? +x.d : 20,
  })).map(x => ({ ...x, c: x.c.filter(j => x.a[j]) })).filter(x => x.t && x.c.length && x.a.filter(Boolean).length >= 2);
  return { title: clean(q?.title, 60) || 'Quiz', qs };
}
const online = g => [...g.players.values()].filter(p => p.on);

function rank(g) {
  const s = [...g.players.values()].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  let r = 0, prev = null;
  s.forEach((p, i) => { if (p.score !== prev) { r = i + 1; prev = p.score; } p.rank = r; });
  g.sorted = s;
}

// ---------- state sent out ----------
function remaining(g) { return g.ph === 'q' ? Math.max(0, g.endsAt - Date.now()) : 0; }

function hostView(g) {
  if (g.kind === 'jeop') return jHostView(g);
  const q = g.q;
  return {
    pin: g.pin, title: g.title, ph: g.ph, qi: g.qi, n: g.qs.length,
    q: q ? { t: q.t, a: q.a, c: q.c, d: q.d } : null,
    rem: remaining(g), cnt: g.cnt,
    answered: [...g.players.values()].filter(p => p.ans).length,
    players: g.sorted.map(p => ({ id: p.id, name: p.name, score: p.score, gained: p.gained, rank: p.rank, on: p.on, answered: !!p.ans, ok: p.ok })),
  };
}
function screenView(g) { // what the big screen shows: never the right answer before the reveal
  if (g.kind === 'jeop') return jScreenView(g);
  const v = hostView(g);
  if (v.q) v.q = { ...v.q, k: g.q.c.length, c: (g.ph === 'reveal' || g.ph === 'board') ? g.q.c : [] };
  v.players = v.players.map(p => ({ ...p, id: '' }));
  return v;
}
function toScreens(g) {
  const v = screenView(g);
  io.to('screen:' + g.pin).emit('screen:state', v);
  if (g.pin === latestPin) io.to('screen:latest').emit('screen:state', v);
}
function playerView(g, p) {
  if (g.kind === 'jeop') return jPlayerView(g, p);
  const q = g.q, reveal = g.ph === 'reveal' || g.ph === 'board';
  return {
    pin: g.pin, title: g.title, ph: g.ph, qi: g.qi, n: g.qs.length,
    q: q && g.ph !== 'lobby' && g.ph !== 'end' ? { t: q.t, a: g.ph === 'ready' ? [] : q.a, d: q.d, k: q.c.length } : null,
    cor: reveal ? q.c : null,
    rem: remaining(g),
    me: { name: p.name, score: p.score, gained: p.gained, ok: p.ok, rank: p.rank, streak: p.streak, ans: p.ans ? p.ans.c : (p.lastAns && p.lastAns.qi === g.qi ? p.lastAns.c : null), total: g.players.size },
    top: g.ph === 'board' || g.ph === 'end' ? g.sorted.slice(0, 5).map(x => [x.name, x.score]) : null,
  };
}
function broadcast(g) {
  g.touched = Date.now();
  if (g.hostSock) io.to(g.hostSock).emit('host:state', hostView(g));
  toScreens(g);
  for (const p of g.players.values()) if (p.sock) io.to(p.sock).emit('player:state', playerView(g, p));
}
let hostOnlyTimer = new Map();
function hostUpdateSoon(g) { // cheap, throttled host refresh while answers stream in
  if (hostOnlyTimer.has(g.pin)) return;
  hostOnlyTimer.set(g.pin, setTimeout(() => { hostOnlyTimer.delete(g.pin); if (g.hostSock) io.to(g.hostSock).emit('host:state', hostView(g)); toScreens(g); }, 150));
}

// ---------- Jeopardy-style board game ----------
function sanitizeBoard(b) {
  const cats = (Array.isArray(b?.cats) ? b.cats : []).slice(0, 6).map(c => ({
    name: clean(c?.name, 40) || 'Category',
    clues: (Array.isArray(c?.clues) ? c.clues : []).slice(0, 5)
      .map((x, r) => ({ v: Math.max(0, Math.min(100000, Math.trunc(+x?.v || (r + 1) * 200))), q: clean(x?.q, 220), a: clean(x?.a, 120) }))
      .filter(x => x.q && x.a),
  })).filter(c => c.clues.length);
  return { title: clean(b?.title, 60) || 'Board game', cats };
}
function jLeft(g) { let n = 0; g.cats.forEach((c, ci) => c.clues.forEach((x, ri) => { if (!g.used.has(ci + '-' + ri)) n++; })); return n; }
function jCur(g, withAnswer) {
  const c = g.cur; if (!c) return null;
  const b = c.buzzer && g.players.get(c.buzzer), w = c.winner && g.players.get(c.winner);
  return { cat: g.cats[c.ci].name, dd: !!c.dd, v: c.v, q: g.ph === 'jdd' ? '' : c.q, a: withAnswer ? c.a : null, buzzer: b ? b.name : null, winner: w ? w.name : null, locked: c.locked.size };
}
function jBase(g) {
  return { kind: 'jeop', pin: g.pin, title: g.title, ph: g.ph, cats: g.cats.map(c => c.name),
    grid: g.cats.map((c, ci) => c.clues.map((x, ri) => ({ v: x.v, used: g.used.has(ci + '-' + ri) }))), left: jLeft(g) };
}
function jHostView(g) {
  return { ...jBase(g), cur: jCur(g, true),
    players: g.sorted.map(p => ({ id: p.id, name: p.name, score: p.score, rank: p.rank, on: p.on })) };
}
function jScreenView(g) { // never shows the answer before the host reveals it
  const v = jHostView(g);
  v.cur = jCur(g, false); // the answer is never sent to the big screen
  v.players = v.players.map(p => ({ ...p, id: '' }));
  return v;
}
function jPlayerView(g, p) {
  const c = g.cur;
  return { ...jBase(g), grid: null, cur: jCur(g, g.ph === 'jreveal'),
    canBuzz: g.ph === 'jbuzz' && !!c && !c.locked.has(p.id), meBuzzer: !!c && c.buzzer === p.id,
    me: { name: p.name, score: p.score, rank: p.rank, total: g.players.size, delta: c ? (c.res[p.id] || 0) : 0 },
    top: g.sorted.slice(0, 5).map(x => [x.name, x.score]) };
}

// ---------- game flow ----------
function nextQ(g) {
  clearTimeout(g.timer);
  g.qi++;
  if (g.qi >= g.qs.length) { g.ph = 'end'; g.q = null; rank(g); return broadcast(g); }
  g.q = g.qs[g.qi]; g.ph = 'ready'; g.cnt = [0, 0, 0, 0];
  for (const p of g.players.values()) { p.ans = null; p.gained = 0; p.ok = false; }
  broadcast(g);
  g.timer = setTimeout(() => {
    g.ph = 'q'; g.t0 = Date.now(); g.endsAt = g.t0 + g.q.d * 1000;
    broadcast(g);
    g.timer = setTimeout(() => reveal(g), g.q.d * 1000 + 300); // small grace for network lag
  }, READY_MS);
}
function reveal(g) {
  if (g.ph !== 'q') return;
  clearTimeout(g.timer);
  const q = g.q, D = q.d * 1000;
  g.ph = 'reveal'; g.cnt = [0, 0, 0, 0];
  for (const p of g.players.values()) {
    if (p.ans) p.ans.c.forEach(j => g.cnt[j]++);
    if (p.ans && p.ans.c.length === q.c.length && p.ans.c.every(j => q.c.includes(j))) {
      p.streak++; p.ok = true;
      p.gained = Math.round(1000 * (1 - Math.min(p.ans.ms, D) / D / 2)) + Math.min(100 * (p.streak - 1), 500);
      p.score += p.gained;
    } else { p.streak = 0; p.ok = false; p.gained = 0; }
    p.lastAns = p.ans ? { qi: g.qi, c: p.ans.c } : null;
  }
  rank(g); broadcast(g);
}
function checkAllAnswered(g) {
  const on = online(g);
  if (g.ph === 'q' && on.length && on.every(p => p.ans)) reveal(g);
}

// ---------- sockets ----------
io.on('connection', sock => {
  let role = null, game = null, me = null;

  sock.on('host:create', (quiz, cb) => {
    if (typeof cb !== 'function') return;
    const qz = sanitizeQuiz(quiz);
    if (!qz.qs.length) return cb({ error: 'This quiz has no complete questions.' });
    const g = { pin: newPin(), hostToken: token(), hostSock: sock.id, title: qz.title, qs: qz.qs, ph: 'lobby', qi: -1, q: null, cnt: [0, 0, 0, 0], players: new Map(), sorted: [], touched: Date.now() };
    games.set(g.pin, g); role = 'host'; game = g; latestPin = g.pin;
    cb({ pin: g.pin, hostToken: g.hostToken });
    broadcast(g);
  });

  sock.on('host:rejoin', ({ pin, hostToken } = {}, cb) => {
    const g = games.get(String(pin));
    if (!g || g.hostToken !== hostToken) return typeof cb === 'function' && cb({ error: 'Game not found' });
    g.hostSock = sock.id; role = 'host'; game = g;
    typeof cb === 'function' && cb({ ok: true });
    broadcast(g);
  });

  const isHost = () => role === 'host' && game && game.hostSock === sock.id;
  const isQuizHost = () => isHost() && game.kind !== 'jeop';
  sock.on('host:start', () => { if (isQuizHost() && (game.ph === 'lobby' || game.ph === 'board')) nextQ(game); });
  sock.on('host:next', () => {
    if (!isQuizHost()) return;
    if (game.ph === 'reveal') { game.ph = 'board'; broadcast(game); }
    else if (game.ph === 'board' || game.ph === 'lobby') nextQ(game);
  });
  sock.on('host:skip', () => { if (isQuizHost()) reveal(game); });
  sock.on('host:kick', id => {
    if (!isHost()) return;
    const p = game.players.get(String(id)); if (!p) return;
    game.players.delete(p.id);
    if (p.sock) io.to(p.sock).emit('player:kicked');
    rank(game); broadcast(game); checkAllAnswered(game);
  });
  sock.on('host:again', () => {
    if (!isQuizHost()) return;
    clearTimeout(game.timer);
    for (const p of game.players.values()) Object.assign(p, { score: 0, streak: 0, gained: 0, ok: false, ans: null, lastAns: null });
    game.qi = -1; game.q = null; game.ph = 'lobby'; rank(game); broadcast(game);
  });
  sock.on('host:end', () => {
    if (!isHost()) return;
    clearTimeout(game.timer);
    for (const p of game.players.values()) if (p.sock) io.to(p.sock).emit('player:ended');
    io.to('screen:' + game.pin).emit('screen:state', null);
    if (latestPin === game.pin) { latestPin = null; io.to('screen:latest').emit('screen:state', null); }
    games.delete(game.pin); game = null; role = null;
  });

  sock.on('jeop:create', (board, cb) => {
    if (typeof cb !== 'function') return;
    const b = sanitizeBoard(board);
    if (!b.cats.length) return cb({ error: 'This board has no clues.' });
    const g = { kind: 'jeop', pin: newPin(), hostToken: token(), hostSock: sock.id, title: b.title, cats: b.cats, used: new Set(), cur: null, ph: 'lobby', players: new Map(), sorted: [], touched: Date.now() };
    // hide 2 Daily Doubles: never on the first row, never two in one category
    const spots = []; b.cats.forEach((c, ci) => c.clues.forEach((x, ri) => { if (ri >= 1) spots.push([ci, ri]); }));
    g.dd = new Set();
    for (let k = 0; k < 2 && spots.length; k++) {
      const [ci, ri] = spots[crypto.randomInt(spots.length)]; g.dd.add(ci + '-' + ri);
      for (let j = spots.length - 1; j >= 0; j--) if (spots[j][0] === ci) spots.splice(j, 1);
    }
    games.set(g.pin, g); role = 'host'; game = g; latestPin = g.pin;
    cb({ pin: g.pin, hostToken: g.hostToken });
    broadcast(g);
  });
  const isJHost = () => isHost() && game.kind === 'jeop';
  sock.on('jeop:start', () => { if (isJHost() && game.ph === 'lobby') { game.ph = 'jboard'; broadcast(game); } });
  sock.on('jeop:pick', ({ ci, ri } = {}) => {
    if (!isJHost() || game.ph !== 'jboard') return;
    const x = game.cats[ci] && game.cats[ci].clues[ri];
    if (!x || game.used.has(ci + '-' + ri)) return;
    const dd = game.dd.has(ci + '-' + ri);
    game.cur = { ci, ri, dd, v: dd ? x.v * 2 : x.v, q: x.q, a: x.a, buzzer: null, winner: null, locked: new Set(), res: {} };
    game.ph = dd ? 'jdd' : 'jclue'; broadcast(game);
  });
  sock.on('jeop:ddshow', () => { if (isJHost() && game.ph === 'jdd') { game.ph = 'jclue'; broadcast(game); } });
  sock.on('jeop:open', () => { if (isJHost() && game.ph === 'jclue') { game.ph = 'jbuzz'; broadcast(game); } });
  sock.on('jeop:judge', ({ ok } = {}) => {
    if (!isJHost() || game.ph !== 'janswer') return;
    const c = game.cur, p = game.players.get(c.buzzer);
    if (p) { const d = ok ? c.v : -c.v; p.score += d; c.res[p.id] = (c.res[p.id] || 0) + d; }
    if (ok) { c.winner = c.buzzer; game.used.add(c.ci + '-' + c.ri); game.ph = 'jreveal'; }
    else {
      c.locked.add(c.buzzer); c.buzzer = null;
      const anyLeft = [...game.players.values()].some(x => x.on && !c.locked.has(x.id));
      if (anyLeft) game.ph = 'jbuzz'; else { game.used.add(c.ci + '-' + c.ri); game.ph = 'jreveal'; }
    }
    rank(game); broadcast(game);
  });
  sock.on('jeop:reveal', () => {
    if (!isJHost() || !['jdd', 'jclue', 'jbuzz', 'janswer'].includes(game.ph)) return;
    game.used.add(game.cur.ci + '-' + game.cur.ri); game.cur.buzzer = null; game.ph = 'jreveal'; broadcast(game);
  });
  sock.on('jeop:board', () => {
    if (!isJHost() || game.ph !== 'jreveal') return;
    game.cur = null; game.ph = jLeft(game) ? 'jboard' : 'jfinal'; rank(game); broadcast(game);
  });
  sock.on('jeop:final', () => { if (isJHost() && game.ph !== 'lobby') { game.cur = null; game.ph = 'jfinal'; rank(game); broadcast(game); } });
  sock.on('jeop:adjust', ({ id, d } = {}) => {
    if (!isJHost()) return;
    const p = game.players.get(String(id)), n = Math.trunc(+d);
    if (!p || !n || Math.abs(n) > 100000) return;
    p.score += n; rank(game); broadcast(game);
  });
  sock.on('jeop:buzz', () => {
    if (role !== 'player' || !game || game.kind !== 'jeop' || !me || !game.players.has(me.id)) return;
    const c = game.cur;
    if (game.ph !== 'jbuzz' || !c || c.locked.has(me.id) || c.buzzer) return;
    c.buzzer = me.id; game.ph = 'janswer'; broadcast(game); // first buzz to reach the server wins
  });

  sock.on('screen:watch', ({ pin } = {}) => {
    const p = String(pin || '').replace(/\D/g, '').slice(0, 6);
    sock.join(p ? 'screen:' + p : 'screen:latest');
    const g = games.get(p || latestPin);
    sock.emit('screen:state', g ? screenView(g) : null);
  });

  sock.on('player:join', ({ pin, name } = {}, cb) => {
    if (typeof cb !== 'function') return;
    const g = games.get(String(pin || '').trim());
    if (!g) return cb({ error: 'No game with that PIN. Check the host screen.' });
    const nm = clean(name, 20);
    if (!nm) return cb({ error: 'Enter a team name.' });
    const taken = [...g.players.values()].find(p => p.name.toLowerCase() === nm.toLowerCase());
    if (taken) return cb({ error: 'That name is taken. Pick another.' });
    if (g.players.size >= MAX_PLAYERS) return cb({ error: 'This game is full.' });
    const p = { id: token().slice(0, 10), token: token(), name: nm, score: 0, streak: 0, gained: 0, ok: false, rank: 0, ans: null, sock: sock.id, on: true };
    g.players.set(p.id, p); role = 'player'; game = g; me = p;
    rank(g);
    cb({ ok: true, token: p.token, id: p.id });
    broadcast(g);
  });

  sock.on('player:rejoin', ({ pin, token: t } = {}, cb) => {
    const g = games.get(String(pin || ''));
    const p = g && [...g.players.values()].find(x => x.token === t);
    if (!p) return typeof cb === 'function' && cb({ error: 'gone' });
    p.sock = sock.id; p.on = true; role = 'player'; game = g; me = p;
    typeof cb === 'function' && cb({ ok: true, name: p.name });
    broadcast(g);
  });

  sock.on('player:answer', ({ qi, c } = {}) => {
    if (role !== 'player' || !game || !me || !game.players.has(me.id)) return;
    const g = game;
    if (g.ph !== 'q' || qi !== g.qi || me.ans) return;
    const picks = [...new Set(Array.isArray(c) ? c : [c])];
    if (!picks.length || picks.some(v => !Number.isInteger(v) || v < 0 || v > 3 || !g.q.a[v])) return;
    if (picks.length !== g.q.c.length) return; // multi-answer questions need exactly that many picks
    me.ans = { c: picks, ms: Date.now() - g.t0 };
    io.to(sock.id).emit('player:state', playerView(g, me));
    hostUpdateSoon(g);
    checkAllAnswered(g);
  });

  sock.on('disconnect', () => {
    if (!game) return;
    if (role === 'player' && me && me.sock === sock.id) {
      me.on = false; me.sock = null;
      hostUpdateSoon(game);
      checkAllAnswered(game);
    }
    if (role === 'host' && game.hostSock === sock.id) game.hostSock = null; // game keeps running; host can rejoin
  });
});

setInterval(() => {
  const now = Date.now();
  for (const [pin, g] of games) if (now - g.touched > GAME_TTL_MS) { clearTimeout(g.timer); games.delete(pin); if (latestPin === pin) latestPin = null; }
}, 60e3);

server.listen(PORT, () => console.log(`Quiz Blitz running on http://localhost:${PORT}`));
