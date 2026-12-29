const http = require('http'), fs = require('fs'), path = require('path'), os = require('os');
const omdb = require('./om-db');
const { createAuth } = require('./auth');
const port = process.env.PORT || 5174;

// Keys: .env in this folder or the one above (same files `npm run dist` uses). Never sent to the page.
let store = null, omRead = null, ENV = {};
for (const f of [path.join(__dirname, '.env'), path.join(__dirname, '..', '.env')]) {
  try {
    const env = omdb.parseEnv(fs.readFileSync(f, 'utf8'));
    ENV = { ...env, ...ENV };
    if (!store && omdb.hasKeys(env)) store = omdb.createStore(env);
    if (!omRead) omRead = omdb.createOmSchedule(env);
  } catch {}
}
// Hosted (Railway): no .env file there; keys come from the service's variables. .env values win when both exist.
{
  const want = [...omdb.KEYS, ...omdb.OM_KEYS, 'OTP_SECRET', 'WA_API_URL', 'WA_SESSION_ID'];
  const env = Object.fromEntries(want.filter(k => process.env[k]).map(k => [k, process.env[k]]));
  ENV = { ...env, ...ENV };
  if (!store && omdb.hasKeys(env)) store = omdb.createStore(env);
  if (!omRead && omdb.OM_KEYS.every(k => env[k])) omRead = omdb.createOmSchedule(env);
}

// Sign in: contact number + WhatsApp OTP, then a 30-day session cookie (auth.js). Needs OTP_SECRET and NUrul_DB.
// Release id: on Railway, the deployed commit (else the deployment), so each update signs everyone out.
// Elsewhere, a fingerprint of the app's own files, so changing the code does the same (a plain restart does not).
const RELEASE = process.env.RAILWAY_GIT_COMMIT_SHA || process.env.RAILWAY_DEPLOYMENT_ID || (() => {
  const h = require('crypto').createHash('sha256');
  for (const f of ['index.html', 'server.js', 'auth.js', 'om-db.js', 'om-shim.js']) { try { h.update(fs.readFileSync(path.join(__dirname, f))); } catch {} }
  return h.digest('hex').slice(0, 16);
})();
const auth = createAuth({ store, omRead, env: ENV, version: RELEASE });
const COOKIE = 'om_session';
const cookieOf = req => { const m = (req.headers.cookie || '').match(/(?:^|;\s*)om_session=([^;]+)/); return m ? decodeURIComponent(m[1]) : ''; };
const setCookie = (req, res, value, maxAgeSec) => res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}`
  + (proto(req) === 'https' ? '; Secure' : ''));
// Signed-in user for a request, or null. Without sign-in (not set up, or no users yet) only this PC gets in,
// as { open:true }; a hosted copy (Railway) always needs a signed-in user.
async function who(req) {
  try {
    // Localhost is the trusted desktop workflow: keep it signed in across restarts and code edits.
    // Hosted access still requires the normal WhatsApp sign-in.
    if (local(req)) return { open: true };
    if (!auth || await auth.open()) return null;
    return await auth.check(cookieOf(req));
  } catch { return null; }
}
const isAdmin = u => !!u && (u.open || (u.access || []).includes('Admin'));

// O&M schedule: pending support tickets from prod_main, cached for 60 s so page refreshes don't hammer the database.
let cache = null, cacheAt = 0;
async function omSchedule() {
  if (!omRead) throw new Error('No prod_main key (PG_PROXY_* in .env) found');
  if (!cache || Date.now() - cacheAt > 60000) { cache = await omRead(); cacheAt = Date.now(); }
  return cache;
}

// NUrul_DB for the page's saved records (reports, drafts, pictures) — the same operations the desktop app
// offers through om-shim.js, here over HTTP. Records are stamped with the signed-in user's name
// (without sign-in: this PC's user name, as in the desktop app).
const me = () => { try { return os.userInfo().username || ''; } catch { return ''; } };
const DB_OPS = {
  stamp: (by, c) => store.stamp(c),
  list: (by, c) => store.list(c),
  get: (by, c, id) => store.get(c, id),
  set: (by, c, id, d) => store.set(c, id, d, by),
  add: (by, c, d) => store.add(c, d, by),
  update: (by, c, id, d) => store.update(c, id, d, by),
  remove: (by, c, id) => store.remove(c, id),
  putBlob: (by, mime, b64) => store.putBlob(mime, b64, by),
};
const byName = u => (u && !u.open && u.name) || (HOSTED ? '' : me());
const WRITES = new Set(['set', 'add', 'update', 'remove']);

// The page gets the same bridge the desktop app's preload gives it, then the same shim.
const BRIDGE = `<script>window.__omBridge={info:()=>fetch('/api/db/info',{cache:'no-store'}).then(r=>r.json()),
call:(op,...args)=>fetch('/api/db',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({op,args})})
.then(async r=>{let j={};try{j=await r.json()}catch(e){}if(!r.ok||j.error)throw new Error(j.error||'HTTP '+r.status);return j.result})};</script>
<script src="/om-shim.js"></script>`;

// Data routes answer signed-in users (or this PC when sign-in is off), and only the page itself
// (no other website can call them from a browser). On Railway nothing counts as "this PC".
const HOSTED = !!(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID);
const local = req => !HOSTED && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
const proto = req => (HOSTED && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim()) || 'http';
const sameOrigin = req => !req.headers.origin || req.headers.origin === proto(req) + '://' + req.headers.host;
const jsonPost = req => req.method === 'POST' && sameOrigin(req) && /^application\/json/i.test(req.headers['content-type'] || '');
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
const readBody = (req, max) => new Promise((ok, no) => {
  let n = 0; const parts = [];
  req.on('data', c => { n += c.length; if (n > max) { no(new Error('Request too large')); req.destroy(); } else parts.push(c); });
  req.on('end', () => ok(Buffer.concat(parts).toString('utf8'))); req.on('error', no);
});
const SIGN_IN = { error: 'Please sign in.' };

http.createServer(async (req, res) => {
  const p = req.url.split('?')[0];

  // ---- sign in ----
  if (p === '/api/auth/me') {
    const u = await who(req);
    return json(res, 200, { required: !!auth, open: !!(u && u.open), user: u && !u.open ? { name: u.name, access: u.access, exp: u.exp } : null });
  }
  if (p === '/api/auth/send' || p === '/api/auth/verify') {
    if (!jsonPost(req)) return json(res, 403, { error: 'Forbidden' });
    if (!auth) return json(res, 503, { error: 'Sign-in is not set up on this server.' });
    try {
      const b = JSON.parse(await readBody(req, 4096) || '{}');
      if (p === '/api/auth/send') { await auth.sendCode(b.phone); return json(res, 200, { sent: true }); }
      const { token, user } = await auth.verifyCode(b.phone, b.code);
      setCookie(req, res, token, Math.floor(auth.SESSION_MS / 1000));
      return json(res, 200, { user });
    } catch (e) { return json(res, e.code >= 400 && e.code < 600 ? e.code : 500, { error: e.message || String(e) }); }
  }
  if (p === '/api/auth/signout') {
    if (!jsonPost(req)) return json(res, 403, { error: 'Forbidden' });
    setCookie(req, res, '', 0);
    return json(res, 200, { ok: true });
  }

  // ---- data: signed-in users only ----
  if (p === '/api/om-schedule' || p === '/api/pm-users' || p === '/api/pm-customers' || p === '/api/db' || p.startsWith('/_blob/')) {
    const u = await who(req);
    if (!u) { if (p.startsWith('/_blob/')) { res.writeHead(401); return res.end(); } return json(res, 401, SIGN_IN); }
    req.who = u;
  }
  if (p === '/api/om-schedule') {
    try { const rows = await omSchedule(); return json(res, 200, { rows, at: cacheAt }); }
    catch (e) { return json(res, 503, { error: e.message || String(e) }); }
  }
  if (p === '/api/pm-users') {
    // Admin → Users: prod_main user names and contact numbers (read-only). Admin users only.
    if (!isAdmin(req.who)) return json(res, 403, { error: 'Only Admin users can see this.' });
    if (!omRead) return json(res, 503, { error: 'No prod_main key (PG_PROXY_* in .env) found' });
    try { return json(res, 200, { rows: await omRead.users() }); }
    catch (e) { return json(res, 503, { error: e.message || String(e) }); }
  }
  if (p === '/api/pm-customers') {
    // Load Profile → new request: prod_main customer search (read-only).
    if (!omRead) return json(res, 503, { error: 'No prod_main key (PG_PROXY_* in .env) found' });
    try { return json(res, 200, { rows: await omRead.customers(new URL(req.url, 'http://x').searchParams.get('q')) }); }
    catch (e) { return json(res, 503, { error: e.message || String(e) }); }
  }
  if (p === '/api/db/info') {
    // Not signed in: report "not connected", so nothing loads until sign-in (the page reloads after signing in).
    const u = await who(req);
    return json(res, 200, { connected: !!store && !!u, me: byName(u) });
  }
  if (p === '/api/db') {
    if (!jsonPost(req)) return json(res, 403, { error: 'Forbidden' });
    if (!store) return json(res, 503, { error: 'NUrul_DB is not connected (no NURUL_PG_PROXY_* in .env)' });
    try {
      const { op, args } = JSON.parse(await readBody(req, 20 * 1024 * 1024));
      const fn = Object.prototype.hasOwnProperty.call(DB_OPS, op) && DB_OPS[op];
      if (!fn) return json(res, 400, { error: 'Unknown operation' });
      const a = Array.isArray(args) ? args : [];
      // Only users with Admin access may change the users list.
      if (WRITES.has(op) && a[0] === 'users' && !isAdmin(req.who)) return json(res, 403, { error: 'Only Admin users can change users.' });
      return json(res, 200, { result: await fn(byName(req.who), ...a) ?? null });
    } catch (e) { return json(res, 500, { error: e.message || String(e) }); }
  }
  if (p.startsWith('/_blob/')) {
    if (!store) { res.writeHead(404); return res.end(); }
    try {
      const b = await store.getBlob(p.slice(7));
      if (!b) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': b.mime, 'Cache-Control': 'private, max-age=31536000, immutable' });
      return res.end(b.data);
    } catch (e) { res.writeHead(502); return res.end(); }
  }
  if (p === '/om-shim.js') {
    return fs.readFile(path.join(__dirname, 'om-shim.js'), (e, d) => {
      if (e) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(d);
    });
  }
  fs.readFile(path.join(__dirname, 'index.html'), 'utf8', (e, d) => {
    if (e) { res.writeHead(500); return res.end('error'); }
    // With a NUrul_DB key, the page saves to NUrul_DB through the bridge; without one it keeps saving in the browser.
    if (store) d = d.replace(/<head>/i, '<head>' + BRIDGE);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(d);
  });
}).listen(port, () => console.log('O&M dashboard on http://localhost:' + port
  + (omRead ? ' (prod_main support tickets)' : ' (no prod_main key)')
  + (store ? ' (NUrul_DB records)' : ' (records saved in the browser)')
  + (auth ? ' (sign-in with WhatsApp OTP)' : ' (sign-in not set up)')));
