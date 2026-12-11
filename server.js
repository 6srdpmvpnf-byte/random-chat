// ランダムチャット サーバー（外部ライブラリ不要・Node.js 18以上）
// 起動: node server.js  → http://localhost:3000
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PASSCODE = process.env.PASSCODE || ''; // 空なら誰でも入れる
// index.html は public フォルダの中でも、server.js と同じ場所でもOK
const htmlPath = [path.join(__dirname, 'public', 'index.html'), path.join(__dirname, 'index.html')].find(p => fs.existsSync(p));
const HTML = fs.readFileSync(htmlPath);

const AGES = ['10代', '20代', '30代', '40代', '50代', '60代以上'];
const clients = new Map(); // token -> client
let queue = [];            // 待っている client の配列

// ブラウザごとのID（クッキー）。localStorageが使えないブラウザでも同じ人だと分かるようにする
function browserId(req, res, headers) {
  const m = /(?:^|;\s*)rcid=([A-Za-z0-9-]{8,40})/.exec(req.headers.cookie || '');
  if (m) return m[1];
  const id = crypto.randomUUID();
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  headers['Set-Cookie'] = `rcid=${id}; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly${secure}`;
  return id;
}

function send(c, obj) { try { c.res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch (e) {} }
function clean(s, n) { return String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, n); }

function broadcastCount() {
  const online = clients.size, waiting = queue.length;
  for (const c of clients.values()) send(c, { type: 'count', online, waiting });
}

function canPair(a, b) {
  if (a === b || a.uid === b.uid) return false;
  // 10代は10代どうしだけでつながる
  if ((a.age === '10代') !== (b.age === '10代')) return false;
  const now = Date.now();
  const skipped = (x, y) => x.blocked.has(y.uid) || (x.skip.get(y.uid) || 0) > now;
  return !skipped(a, b) && !skipped(b, a);
}

function tryMatch(c) {
  queue = queue.filter(x => x !== c && clients.has(x.token));
  const p = queue.find(x => canPair(c, x));
  if (!p) { queue.push(c); c.state = 'wait'; send(c, { type: 'waiting' }); return; }
  queue = queue.filter(x => x !== p);
  c.state = p.state = 'chat';
  c.partner = p; p.partner = c;
  send(c, { type: 'matched', nick: p.nick, age: p.age });
  send(p, { type: 'matched', nick: c.nick, age: c.age });
}

function endChat(c, reason) {
  const p = c.partner;
  c.partner = null;
  if (p && p.partner === c) {
    p.partner = null; p.state = 'idle';
    p.skip.set(c.uid, Date.now() + 30000);
    send(p, { type: 'left', reason });
  }
  if (p) c.skip.set(p.uid, Date.now() + 30000);
}

function leaveQueue(c) { queue = queue.filter(x => x !== c); }

const actions = {
  find(c, body) { if (body && body.nick != null) c.nick = clean(body.nick, 16) || '名無しさん'; if (body && AGES.includes(body.age)) c.age = body.age; endChat(c, 'next'); leaveQueue(c); tryMatch(c); },
  cancel(c) { leaveQueue(c); endChat(c, 'next'); c.state = 'idle'; },
  block(c) { if (c.partner) c.blocked.add(c.partner.uid); actions.find(c); },
  msg(c, body) {
    const text = clean(body.text, 500);
    if (!text || !c.partner) return;
    const now = Date.now();
    c.sent = c.sent.filter(t => now - t < 5000);
    if (c.sent.length >= 10) return send(c, { type: 'slow' });
    c.sent.push(now);
    send(c.partner, { type: 'msg', text });
  },
  typing(c, body) { if (c.partner) send(c.partner, { type: 'typing', on: !!body.on }); },
  ping() {},
  bye(c) { drop(c); },
};

// 接続が切れたのに残ってしまった人を片づける
function drop(c) {
  if (c.gone) return;
  c.gone = true;
  clearInterval(c.hb);
  clients.delete(c.token); leaveQueue(c); endChat(c, 'gone');
  try { c.res.end(); } catch (e) {}
  broadcastCount();
}
setInterval(() => {
  const limit = Date.now() - 60000;
  for (const c of [...clients.values()]) if (c.lastSeen < limit) drop(c);
}, 15000);

function readBody(req, cb) {
  let data = '';
  req.on('data', ch => { data += ch; if (data.length > 4000) req.destroy(); });
  req.on('end', () => { try { cb(JSON.parse(data || '{}')); } catch (e) { cb(null); } });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');

  if (req.method === 'GET' && url.pathname === '/') {
    const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' };
    browserId(req, res, headers);
    res.writeHead(200, headers);
    return res.end(HTML);
  }

  if (req.method === 'GET' && url.pathname === '/config') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ needPass: !!PASSCODE }));
  }

  if (req.method === 'GET' && url.pathname === '/check') {
    res.writeHead(PASSCODE && url.searchParams.get('pass') !== PASSCODE ? 403 : 204);
    return res.end();
  }

  if (req.method === 'GET' && url.pathname === '/events') {
    if (PASSCODE && url.searchParams.get('pass') !== PASSCODE) { res.writeHead(403); return res.end('passcode'); }
    const headers = { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' };
    const bid = browserId(req, res, headers);
    // 同じブラウザの古い接続（閉じたはずの画面・タブ）は、ここで片づける
    for (const old of [...clients.values()]) if (old.uid === bid) { send(old, { type: 'replaced' }); drop(old); }
    res.writeHead(200, headers);
    const c = {
      token: crypto.randomUUID(), res,
      uid: bid,
      nick: clean(url.searchParams.get('nick'), 16) || '名無しさん',
      age: '', state: 'idle', partner: null, lastSeen: Date.now(), gone: false, skip: new Map(), blocked: new Set(), sent: [],
    };
    for (const u of String(url.searchParams.get('blocked') || '').split(',').slice(0, 50)) if (u) c.blocked.add(clean(u, 20));
    clients.set(c.token, c);
    send(c, { type: 'hello', token: c.token });
    broadcastCount();
    c.hb = setInterval(() => { try { res.write(': hb\n\n'); } catch (e) {} }, 20000);
    req.on('close', () => drop(c));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api') {
    return readBody(req, body => {
      const c = body && clients.get(body.token);
      const fn = body && Object.hasOwn(actions, body.action) && actions[body.action];
      if (!c || !fn) { res.writeHead(400); return res.end(); }
      c.lastSeen = Date.now();
      fn(c, body); broadcastCount();
      res.writeHead(204); res.end();
    });
  }

  res.writeHead(404); res.end('not found');
});

server.listen(PORT, () => console.log(`ランダムチャット起動: http://localhost:${PORT}`));
