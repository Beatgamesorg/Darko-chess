'use strict';
/* سرور مستقل DARKO CHESS: خود سایت + حساب‌ها + داده‌ی آنلاین. بدون هیچ کتابخانه‌ای (Node 18 به بالا). */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const ROOT = path.resolve(__dirname, '..');
const PORT = process.env.PORT || 3000;
const DATA = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'), 'db.json');
const DOMAIN = '@darkochess.example.com';

/* ---------- ذخیره‌سازی ---------- */
let store = {db:{}, accounts:{}, tokens:{}};
fs.mkdirSync(path.dirname(DATA), {recursive:true});
if (fs.existsSync(DATA)) store = JSON.parse(fs.readFileSync(DATA, 'utf8'));
let dirty = false;
function flush() {
  if (!dirty) return;
  dirty = false;
  fs.writeFileSync(DATA + '.tmp', JSON.stringify(store));
  fs.renameSync(DATA + '.tmp', DATA);
}
setInterval(flush, 1000).unref();
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { flush(); process.exit(0); });

/* ---------- درخت داده ---------- */
const BAD = new Set(['__proto__', 'constructor', 'prototype', '']);
const own = (o, k) => o !== null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
function split(p) {
  if (typeof p !== 'string' || p.length > 300) throw fail(400, 'bad path');
  const parts = p.split('/').filter(Boolean);
  if (!parts.length || parts.length > 12 || parts.some(k => BAD.has(k))) throw fail(400, 'bad path');
  return parts;
}
// مقدار را مثل Firebase تمیز می‌کند: null و شیء خالی حذف می‌شوند
function clean(v, depth = 0) {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'object') return v;
  if (depth > 12) throw fail(400, 'too deep');
  const out = Array.isArray(v) ? [] : {};
  let n = 0;
  for (const k of Object.keys(v)) {
    if (BAD.has(k)) throw fail(400, 'bad key');
    const c = clean(v[k], depth + 1);
    if (c !== null) { out[k] = c; n++; }
  }
  return n ? out : null;
}
const read = parts => parts.reduce((o, k) => own(o, k) ? o[k] : null, store.db);
function write(parts, value) {
  let o = store.db; const trail = [];
  for (const k of parts.slice(0, -1)) {
    if (!own(o, k) || typeof o[k] !== 'object') { if (value === null) return; o[k] = {}; }
    trail.push([o, k]); o = o[k];
  }
  const last = parts[parts.length - 1];
  if (value === null) delete o[last]; else o[last] = value;
  for (let i = trail.length - 1; i >= 0; i--) { const [p, k] = trail[i]; if (Object.keys(p[k]).length) break; delete p[k]; }
  dirty = true;
}

/* ---------- قوانین دسترسی (همان قوانین Firebase بازی) ---------- */
function canRead(user, p) {
  if (!user) return false;
  const [root, a] = p;
  if (['darkoUsers', 'darkoFriends', 'darkoInbox'].includes(root)) return a === user.uid;
  if (root === 'darkoNames' || root === 'darkoOnline' || root === 'darkoBoard' || root === 'darkoTours') return true;
  if (root === 'darkoQueue' || root === 'darkoGroups') return !!a;
  return false;
}
const str = (v, max) => typeof v === 'string' && v.length <= max;
// نود بعد از نوشتن چه شکلی می‌شود (برای اعتبارسنجی)
function after(p, depth, value) {
  if (p.length === depth) return value;
  const node = JSON.parse(JSON.stringify(read(p.slice(0, depth)) || {}));
  let o = node;
  for (const k of p.slice(depth, -1)) o = own(o, k) && typeof o[k] === 'object' ? o[k] : (o[k] = {});
  if (value === null) delete o[p[p.length - 1]]; else o[p[p.length - 1]] = value;
  return clean(node);
}
function canWrite(user, p, value) {
  if (!user) return false;
  const [root, a, b, c] = p, me = user.uid;
  const exists = n => read(p.slice(0, n)) !== null;
  switch (root) {
    case 'darkoNames': return p.length === 2 && user.email === a + DOMAIN && value === me;
    case 'darkoFriends': case 'darkoOnline': return a === me;
    case 'darkoUsers': return a === me;
    case 'darkoBoard': {
      if (a !== me) return false;
      const n = after(p, 2, value);
      return n === null || (str(n.name, 20) && typeof n.rating === 'number' && JSON.stringify(n).length < 45000);
    }
    case 'darkoInbox': {
      if (p.length < 3) return false;
      if (a !== me && (exists(3) || !value || value.from !== me)) return false;
      const n = after(p, 3, value);
      return n === null || (str(n.name, 20) && str(n.code, 40));
    }
    case 'darkoTours': {
      if (b === 'meta') return !exists(3);
      if (b !== 'players' || c !== me) return false;
      const n = after(p, 4, value);
      return n === null || (str(n.name, 20) && typeof n.score === 'number');
    }
    case 'darkoQueue': return p.length >= 2;
    case 'darkoGroups': {
      if (p.length < 3) return false;
      const member = () => read(['darkoGroups', a, 'members', me]) !== null;
      if (b === 'meta') return !exists(3);
      if (b === 'members') { if (c !== me) return false; const n = after(p, 4, value); return n === null || str(n.name, 20); }
      if (b === 'chat') return p.length === 4 && !exists(4) && member() && !!value && value.uid === me && str(value.text, 300);
      if (b === 'game') return member();
      return false;
    }
    default: return false;
  }
}

/* ---------- اتصال زنده ---------- */
const streams = new Map();           // sid → {res, user, subs:Map(path → آخرین مقدار), bye:Map}
const push = (s, data) => s.res.write(`data: ${JSON.stringify(data)}\n\n`);
function notify(changed) {
  for (const s of streams.values()) for (const [key, sub] of s.subs) {
    const n = Math.min(sub.parts.length, changed.length);
    if (sub.parts.slice(0, n).join('/') !== changed.slice(0, n).join('/') || !canRead(s.user, sub.parts)) continue;
    const json = JSON.stringify(read(sub.parts));
    if (json !== sub.last) { sub.last = json; push(s, {path:key, value:JSON.parse(json)}); }
  }
}
function apply(user, parts, value) {
  value = clean(value);
  if (!canWrite(user, parts, value)) throw fail(403, 'permission_denied');
  write(parts, value);
  if (JSON.stringify(store.db).length > 50e6) console.warn('database is large');
  notify(parts);
}
setInterval(() => { for (const s of streams.values()) s.res.write(': ping\n\n'); }, 20000).unref();

/* ---------- حساب‌ها ---------- */
const hits = new Map();
setInterval(() => hits.clear(), 10 * 60 * 1000).unref();
function limit(key, max) { const n = (hits.get(key) || 0) + 1; hits.set(key, n); if (n > max) throw fail(429, 'auth/too-many-requests'); }
const hash = (pass, salt) => new Promise((ok, no) => crypto.scrypt(pass, salt, 32, (e, k) => e ? no(e) : ok(k.toString('hex'))));
const session = acc => {
  const token = crypto.randomBytes(32).toString('hex');
  store.tokens[token] = {uid:acc.uid, email:acc.email, t:Date.now()}; dirty = true;
  return {token, uid:acc.uid, email:acc.email};
};
async function account(action, body, ip) {
  limit(ip + action, action === 'signup' ? 8 : 30);
  const {email, password} = body;
  if (!str(email, 60) || !new RegExp(`^[a-z0-9_]{3,16}${DOMAIN.replace(/\./g, '\\.')}$`).test(email)) throw fail(400, 'auth/invalid-email');
  if (!str(password, 64) || password.length < 6) throw fail(400, 'auth/weak-password');
  const old = own(store.accounts, email) ? store.accounts[email] : null;
  if (action === 'signup') {
    if (old) throw fail(400, 'auth/email-already-in-use');
    const salt = crypto.randomBytes(16).toString('hex'), h = await hash(password, salt);
    if (own(store.accounts, email)) throw fail(400, 'auth/email-already-in-use');
    const acc = store.accounts[email] = {uid:crypto.randomBytes(14).toString('hex'), email, salt, h};
    return session(acc);
  }
  limit('login:' + email, 20);
  if (!old || !crypto.timingSafeEqual(Buffer.from(await hash(password, old.salt)), Buffer.from(old.h))) throw fail(400, 'auth/invalid-credential');
  return session(old);
}

/* ---------- HTTP ---------- */
function fail(status, code) { return Object.assign(Error(code), {status, code}); }
const TYPES = {'.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.json':'application/json', '.png':'image/png', '.jpg':'image/jpeg', '.mp3':'audio/mpeg', '.woff2':'font/woff2'};
const PUBLIC = /^\/(index\.html|manifest\.json|sw\.js|icon-\d+\.png|lib\/[\w./-]+)$/;
const send = (res, status, data) => { res.writeHead(status, {'Content-Type':'application/json', 'Cache-Control':'no-store'}); res.end(JSON.stringify(data)); };
const body = req => new Promise((ok, no) => {
  let size = 0; const chunks = [];
  req.on('data', d => { size += d.length; if (size > 200000) { no(fail(413, 'too large')); req.destroy(); } else chunks.push(d); });
  req.on('end', () => { try { ok(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch (e) { no(fail(400, 'bad json')); } });
});
const userOf = token => typeof token === 'string' && own(store.tokens, token) ? store.tokens[token] : null;

async function api(req, res, url) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0];
  if (req.method === 'GET' && url.pathname === '/api/stream') {
    const sid = crypto.randomBytes(16).toString('hex');
    const s = {res, user:null, subs:new Map(), bye:new Map()};
    res.writeHead(200, {'Content-Type':'text/event-stream', 'Cache-Control':'no-cache', 'X-Accel-Buffering':'no'});
    streams.set(sid, s); push(s, {sid, now:Date.now()});
    req.on('close', () => {
      streams.delete(sid);
      for (const [key, value] of s.bye) try { apply(s.user, split(key), value); } catch (e) {}
    });
    return;
  }
  if (req.method !== 'POST') throw fail(405, 'method');
  const b = await body(req);
  if (url.pathname === '/api/auth/signup' || url.pathname === '/api/auth/signin') return send(res, 200, await account(url.pathname.split('/').pop(), b, ip));
  const user = userOf(b.token);
  if (url.pathname === '/api/auth/me') return send(res, 200, {user:user && {uid:user.uid, email:user.email}});
  if (url.pathname === '/api/auth/signout') { delete store.tokens[b.token]; dirty = true; return send(res, 200, {}); }
  if (!user) throw fail(401, 'permission_denied');
  if (url.pathname !== '/api/db') throw fail(404, 'not found');
  const {op, sid} = b, s = streams.get(sid);
  if (s) s.user = user;
  const parts = split(b.path), key = parts.join('/');
  if (op === 'get') { if (!canRead(user, parts)) throw fail(403, 'permission_denied'); return send(res, 200, {value:read(parts)}); }
  if (op === 'set') apply(user, parts, b.value);
  else if (op === 'update') for (const k of Object.keys(b.value || {})) apply(user, [...parts, ...split(k)], b.value[k]);
  else if (op === 'cas') {          // برای transaction: فقط اگر مقدار از زمان خواندن عوض نشده باشد
    if (!canRead(user, parts)) throw fail(403, 'permission_denied');
    if (JSON.stringify(read(parts)) !== JSON.stringify(clean(b.expect))) return send(res, 200, {ok:false, value:read(parts)});
    apply(user, parts, b.value);
  } else if (!s) throw fail(409, 'no stream');
  else if (op === 'on') {
    if (!canRead(user, parts)) throw fail(403, 'permission_denied');
    if (s.subs.size >= 40) throw fail(429, 'too many listeners');
    const json = JSON.stringify(read(parts));
    s.subs.set(key, {parts, last:json}); push(s, {path:key, value:JSON.parse(json)});
  } else if (op === 'off') s.subs.delete(key);
  else if (op === 'bye') { if (s.bye.size >= 20) throw fail(429, 'too many'); s.bye.set(key, b.value); }
  else if (op === 'nobye') s.bye.delete(key);
  else throw fail(400, 'bad op');
  send(res, 200, {ok:true});
}

function file(req, res, url) {
  let p = url.pathname === '/' ? '/index.html' : url.pathname;
  if (p === '/client.js') p = '/server/client.js';
  else if (!PUBLIC.test(p) || p.includes('..')) { res.writeHead(404); return res.end('not found'); }
  fs.readFile(path.join(ROOT, p), (e, data) => {
    if (e) { res.writeHead(404); return res.end('not found'); }
    // روی این سرور، به جای Firebase از client.js استفاده می‌شود
    if (p === '/index.html') data = data.toString().replace('<head>', '<head><script src="client.js"></script>');
    res.writeHead(200, {'Content-Type':TYPES[path.extname(p)] || 'application/octet-stream', 'Cache-Control':p.startsWith('/lib/') ? 'public, max-age=86400' : 'no-cache'});
    res.end(data);
  });
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (!url.pathname.startsWith('/api/')) return file(req, res, url);
  api(req, res, url).catch(e => { if (!e.status) console.error(e); if (!res.headersSent) send(res, e.status || 500, {error:e.code || 'server error'}); });
}).listen(PORT, () => console.log('DARKO CHESS: http://localhost:' + PORT));
