// Sign in with contact number + WhatsApp OTP, then a 30-day session.
//
// OTP: 6 digits from HMAC(OTP_SECRET, <30-second time window> + ":" + <mobile number>), so a new code every 30 s.
// The secret stays on this server (.env); without it the code cannot be worked out from the time and number.
// A code is accepted in its own window and the next one (about 30-60 s), to allow for WhatsApp delivery.
// Codes go out through the Baileys WhatsApp API session (WA_API_URL / WA_SESSION_ID).
//
// Only numbers of users in Admin -> Users (NUrul_DB 'users'; a linked user's number comes from prod_main) can sign in.
// The session is a signed cookie value: user id, number, expiry (30 days) and app release; it is re-checked
// against the users list. A new release (an update) ends every session, so everyone signs in again.
const crypto = require('node:crypto');

const WIN = 30 * 1000, SESSION_MS = 30 * 24 * 3600 * 1000, LOCK_MS = 5 * 60 * 1000, MAX_FAILS = 5;
const norm = v => { let d = String(v || '').replace(/\D/g, ''); if (d.startsWith('60')) d = '0' + d.slice(2); return d; };
const validMobile = n => /^01[0-9]{8,9}$/.test(n);
const fail = (code, message) => Object.assign(new Error(message), { code });

// `version` names the running release of the app. A session only works on the release it was made on,
// so every update signs everyone out (as well as the 30-day limit).
function createAuth({ store, omRead, env, version = '' }) {
  const secret = env && env.OTP_SECRET;
  if (!store || !secret) return null;
  const api = String(env.WA_API_URL || 'https://ee-baileys-production.up.railway.app').replace(/\/+$/, '');
  const sessionId = env.WA_SESSION_ID || 'eternalgy-auth';
  const hmac = s => crypto.createHmac('sha256', secret).update(s).digest();
  const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

  // 6-digit code for a number in a 30-second window (dynamic truncation, as in TOTP).
  const codeFor = (n, w) => { const h = hmac(w + ':' + n), o = h[h.length - 1] & 15; return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0'); };

  // Users, refreshed at most every 30 s.
  let cache = null, cacheAt = 0;
  async function users() {
    if (cache && Date.now() - cacheAt < 30000) return cache;
    const [list, pm] = await Promise.all([store.list('users'), omRead ? omRead.users().catch(() => []) : []]);
    const byPm = new Map(pm.map(p => [p.id, p]));
    cache = list.map(({ id, data: d }) => ({ id, name: d.name || '', access: Array.isArray(d.access) ? d.access : [],
      phones: [d.phone, d.pm && byPm.get(d.pm) && byPm.get(d.pm).contact].map(norm).filter(validMobile) }));
    cacheAt = Date.now();
    return cache;
  }
  const userByPhone = async n => (await users()).find(u => u.phones.includes(n));

  const lastSent = new Map(), fails = new Map();

  async function sendCode(phone) {
    const n = norm(phone);
    if (!validMobile(n)) throw fail(400, 'Enter a Malaysian mobile number, e.g. 012-345 6789.');
    if (!await userByPhone(n)) throw fail(403, 'This number is not registered. Ask an admin to add you in Admin → Users.');
    const wait = Math.ceil(((lastSent.get(n) || 0) + WIN - Date.now()) / 1000);
    if (wait > 0) throw fail(429, `Please wait ${wait} s before asking for another code.`);
    const code = codeFor(n, Math.floor(Date.now() / WIN));
    const r = await fetch(api + '/messages/send', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20000),
      body: JSON.stringify({ sessionId, to: '6' + n, text: `Your Eternalgy Engineering (Electrical and o&m) System verification code is ${code}.` }),
    });
    let j = {};
    try { j = await r.json(); } catch {}
    if (!r.ok || j.error || j.status !== 'sent') throw fail(502, 'Could not send the WhatsApp code: ' + (j.error || j.message || 'HTTP ' + r.status));
    lastSent.set(n, Date.now());
  }

  const sign = p => hmac('session:' + p).toString('base64url');

  // Correct code -> session token valid for 30 days.
  async function verifyCode(phone, code) {
    const n = norm(phone), f = fails.get(n), now = Date.now();
    if (f && f.n >= MAX_FAILS && now - f.t < LOCK_MS) throw fail(429, 'Too many wrong codes. Try again in 5 minutes.');
    const w = Math.floor(now / WIN), c = String(code || '');
    if (!/^\d{6}$/.test(c) || ![w, w - 1].some(x => same(codeFor(n, x), c))) {
      const g = f && now - f.t < LOCK_MS ? f : { n: 0, t: now }; g.n++; fails.set(n, g);
      throw fail(401, 'That code is wrong or has expired. Ask for a new one.');
    }
    fails.delete(n);
    const u = await userByPhone(n);
    if (!u) throw fail(403, 'This number is not registered.');
    const p = Buffer.from(JSON.stringify({ u: u.id, p: n, e: now + SESSION_MS, v: version })).toString('base64url');
    return { token: p + '.' + sign(p), user: { name: u.name, access: u.access } };
  }

  // Token -> signed-in user, or null (bad signature, expired, or user removed / number changed).
  async function check(token) {
    const [p, s] = String(token || '').split('.');
    if (!p || !s || !same(s, sign(p))) return null;
    let o; try { o = JSON.parse(Buffer.from(p, 'base64url').toString()); } catch { return null; }
    if (!o || !o.e || o.e < Date.now() || o.v !== version) return null;   // expired, or made before the last update
    const u = (await users()).find(x => x.id === o.u);
    if (!u || !u.phones.includes(o.p)) return null;
    return { id: u.id, name: u.name, access: u.access, exp: o.e };
  }

  // No users registered yet: sign-in is not required (so nobody is locked out before Admin -> Users is set up).
  const open = async () => !(await users()).length;

  return { sendCode, verifyCode, check, open, users, SESSION_MS };
}

module.exports = { createAuth };
