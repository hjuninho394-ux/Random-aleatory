// Servidor do video chat aleatorio. Nao precisa instalar nada: node server.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const users = new Map();    // id -> usuario conectado
const reports = new Map();  // ip -> quem denunciou
const banned = new Map();   // ip -> fim do bloqueio

// STUN gratuito. TURN (opcional) ajuda em redes moveis: configure TURN_URL, TURN_USER e TURN_PASS.
const iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
if (process.env.TURN_URL) iceServers.push({
  urls: process.env.TURN_URL.split(','),
  username: process.env.TURN_USER,
  credential: process.env.TURN_PASS
});

const getIp = req => req.headers['cf-connecting-ip'] ||
  (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;

function send(u, event, data = {}) {
  u.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
const online = () => users.forEach(u => send(u, 'online', { n: users.size }));

function canMatch(a, b) {
  if (a === b || a.partner || b.partner || !a.waiting || !b.waiting) return false;
  if (a.blocked.has(b.ip) || b.blocked.has(a.ip)) return false;
  // evita repetir a mesma pessoa logo em seguida
  const repeat = a.last === b.id || b.last === a.id;
  return !repeat || Date.now() - Math.max(a.since, b.since) > 4000;
}

function match(a) {
  for (const b of users.values()) {
    if (!canMatch(a, b)) continue;
    const m = crypto.randomUUID();
    a.partner = b; b.partner = a;
    a.match = b.match = m;
    a.waiting = b.waiting = false;
    send(a, 'match', { m, nick: b.nick, initiator: true });
    send(b, 'match', { m, nick: a.nick, initiator: false });
    return;
  }
}

function wait(u) {
  u.waiting = true;
  u.since = Date.now();
  send(u, 'waiting');
  match(u);
}

// Desfaz a dupla. O outro volta automaticamente para a fila.
function unpair(u) {
  const p = u.partner;
  if (!p) return;
  u.last = p.id; p.last = u.id;
  u.partner = p.partner = null;
  u.match = p.match = null;
  wait(p);
}

function report(u) {
  const p = u.partner;
  if (!p) return;
  u.blocked.add(p.ip);
  const who = reports.get(p.ip) || new Set();
  who.add(u.ip);
  reports.set(p.ip, who);
  if (who.size >= 3) { // 3 denunciantes diferentes = 24h fora
    banned.set(p.ip, Date.now() + 864e5);
    reports.delete(p.ip);
    send(p, 'banned');
    p.res.end();
  }
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const ip = getIp(req);

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
  }

  if (req.method === 'GET' && url.pathname === '/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no'
    });
    if (banned.get(ip) > Date.now()) return res.end('event: banned\ndata: {}\n\n');
    const u = {
      id: crypto.randomUUID(), res, ip,
      nick: (url.searchParams.get('nick') || 'anon').slice(0, 20),
      partner: null, match: null, last: null, blocked: new Set()
    };
    users.set(u.id, u);
    req.on('close', () => { users.delete(u.id); unpair(u); online(); });
    send(u, 'hello', { id: u.id, iceServers });
    online();
    return wait(u);
  }

  if (req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 20000) req.destroy(); });
    req.on('end', () => {
      let msg;
      try { msg = JSON.parse(body); } catch { msg = null; }
      const u = msg && users.get(msg.id);
      if (!u) { res.writeHead(404); return res.end(); }
      // ignora mensagens de uma conversa que ja acabou
      if (u.partner && msg.m === u.match) {
        if (url.pathname === '/signal') send(u.partner, 'signal', { m: u.match, data: msg.data });
        if (url.pathname === '/report') report(u);
        if (url.pathname === '/report' || url.pathname === '/next') { unpair(u); wait(u); }
      }
      res.writeHead(204); res.end();
    });
    return;
  }

  res.writeHead(404); res.end();
}).listen(PORT, () => console.log('Rodando em http://localhost:' + PORT));

setInterval(() => users.forEach(u => u.waiting && match(u)), 2000);
setInterval(() => users.forEach(u => u.res.write(': ping\n\n')), 20000);
