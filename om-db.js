'use strict';
// NUrul_DB storage for the O&M dashboard. Runs in the Electron main process only: the page
// never sees the key and can only reach the fixed operations below, never arbitrary SQL.
//
// Tables (created on first use, never touches any other table):
//   public.om_docs  — one row per record: (collection, id) -> data jsonb
//   public.om_blobs — pictures and attachments referenced by the page as /_blob/<id>

const crypto = require('node:crypto');

// The only collections the page may read or write.
const COLLECTIONS = new Set(['reports', 'issues', 'rectify', 'drawings', 'loadprofiles', 'manuals', 'tcjobs', 'omcustomers', 'stvisits', 'users']);
const KEYS = ['NURUL_PG_PROXY_URL', 'NURUL_PG_PROXY_DATABASE', 'NURUL_PG_PROXY_TOKEN'];

function parseEnv(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}
const hasKeys = env => KEYS.every(k => env && env[k]);

function createStore(env) {
  if (!hasKeys(env)) return null;
  const { NURUL_PG_PROXY_URL: url, NURUL_PG_PROXY_DATABASE: dbName, NURUL_PG_PROXY_TOKEN: token } = env;

  async function q(sql, params = []) {
    const r = await fetch(url, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ db_name: dbName, sql, params }),
      signal: AbortSignal.timeout(20000),
    });
    let j = {};
    try { j = await r.json(); } catch {}
    if (!r.ok || j.error) throw new Error(j.error || 'HTTP ' + r.status);
    return j.rows || [];
  }

  let ready = null;
  const ensure = () => ready || (ready = (async () => {
    await q(`create table if not exists public.om_docs (
      collection text not null, id text not null, data jsonb not null,
      created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
      updated_by text, primary key (collection, id))`);
    await q(`create table if not exists public.om_blobs (
      id text primary key, mime text not null, data text not null,
      created_at timestamptz not null default now(), created_by text)`);
  })().catch(e => { ready = null; throw e; }));

  const col = c => { if (!COLLECTIONS.has(c)) throw new Error('Unknown collection: ' + c); return c; };
  const docId = id => { const s = String(id || ''); if (!/^[A-Za-z0-9_-]{1,80}$/.test(s)) throw new Error('Bad id'); return s; };
  const obj = d => { if (!d || typeof d !== 'object' || Array.isArray(d)) throw new Error('Bad data'); return JSON.stringify(d); };
  const newId = () => crypto.randomBytes(15).toString('base64url').replace(/[^A-Za-z0-9]/g, '').slice(0, 20) || ('x' + Date.now());

  return {
    async ping() { await ensure(); await q('select 1'); return true; },
    // Cheap change check: count + latest update. The page only refetches a collection when it moves.
    async stamp(c) {
      await ensure();
      const [r] = await q('select count(*)::int as n, coalesce(max(updated_at), \'epoch\')::text as t from public.om_docs where collection = $1', [col(c)]);
      return r.n + '|' + r.t;
    },
    async list(c) {
      await ensure();
      const rows = await q('select id, data from public.om_docs where collection = $1 order by created_at', [col(c)]);
      return rows.map(r => ({ id: r.id, data: typeof r.data === 'string' ? JSON.parse(r.data) : r.data }));
    },
    async get(c, id) {
      await ensure();
      const rows = await q('select data from public.om_docs where collection = $1 and id = $2', [col(c), docId(id)]);
      if (!rows.length) return null;
      return typeof rows[0].data === 'string' ? JSON.parse(rows[0].data) : rows[0].data;
    },
    async set(c, id, data, who) {
      await ensure();
      await q(`insert into public.om_docs (collection, id, data, updated_by) values ($1, $2, $3::jsonb, $4)
               on conflict (collection, id) do update set data = excluded.data, updated_at = now(), updated_by = excluded.updated_by`,
        [col(c), docId(id), obj(data), String(who || '').slice(0, 100)]);
      return true;
    },
    async add(c, data, who) {
      const id = newId();
      await this.set(c, id, data, who);
      return id;
    },
    // Field-level merge done in the database, so two people editing the same record
    // at once each keep their own changes.
    async update(c, id, patch, who) {
      await ensure();
      const rows = await q(`update public.om_docs set data = data || $3::jsonb, updated_at = now(), updated_by = $4
                            where collection = $1 and id = $2 returning id`,
        [col(c), docId(id), obj(patch), String(who || '').slice(0, 100)]);
      if (!rows.length) throw new Error('Record not found (it may have been deleted)');
      return true;
    },
    async remove(c, id) {
      await ensure();
      await q('delete from public.om_docs where collection = $1 and id = $2', [col(c), docId(id)]);
      return true;
    },
    async putBlob(mime, base64, who) {
      await ensure();
      if (!/^[\w.+-]+\/[\w.+-]+$/.test(String(mime || ''))) mime = 'application/octet-stream';
      if (typeof base64 !== 'string' || !/^[A-Za-z0-9+/=]+$/.test(base64)) throw new Error('Bad file data');
      if (base64.length > 14 * 1024 * 1024) throw new Error('File is too large (over 10 MB)');
      const id = 'b' + crypto.randomBytes(12).toString('hex');
      await q('insert into public.om_blobs (id, mime, data, created_by) values ($1, $2, $3, $4)', [id, mime, base64, String(who || '').slice(0, 100)]);
      return id;
    },
    async getBlob(id) {
      await ensure();
      if (!/^b[0-9a-f]{24}$/.test(String(id))) return null;
      const rows = await q('select mime, data from public.om_blobs where id = $1', [id]);
      return rows.length ? { mime: rows[0].mime, data: Buffer.from(rows[0].data, 'base64') } : null;
    },
  };
}

// O&M schedule: pending support tickets from the main app (prod_main, public.support_ticket), read-only key.
// Returns pending tickets (any status except solved / deleted; empty counts as unread) and solved ones;
// the page lists only pending, the site issue summary also counts solved. Deleted are left out. Never writes.
const OM_KEYS = ['PG_PROXY_URL', 'PG_PROXY_DATABASE', 'PG_PROXY_TOKEN'];
function createOmSchedule(env) {
  if (!OM_KEYS.every(k => env && env[k])) return null;
  const { PG_PROXY_DATABASE: dbName, PG_PROXY_TOKEN: token } = env;
  // Accept the proxy's base address or its /api/sql endpoint.
  const url = /\/api\/sql\/?$/.test(env.PG_PROXY_URL) ? env.PG_PROXY_URL : env.PG_PROXY_URL.replace(/\/+$/, '') + '/api/sql';
  const run = async (sql, params = []) => {
    const r = await fetch(url, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ db_name: dbName, sql, params }),
      signal: AbortSignal.timeout(20000),
    });
    let j = {};
    try { j = await r.json(); } catch {}
    if (!r.ok || j.error) throw new Error(j.error || 'HTTP ' + r.status);
    return j.rows || [];
  };
  const omSchedule = () => run(OM_SCHEDULE_SQL);
  // Admin → Users: names and contact numbers of the main app's users (read-only, blocked users left out).
  omSchedule.users = () => run(PM_USERS_SQL);
  // Load Profile → new request: customers whose name contains the text (read-only, at most 20).
  omSchedule.customers = q => {
    const s = String(q || '').trim().slice(0, 80);
    if (s.length < 2) return Promise.resolve([]);
    return run(PM_CUSTOMERS_SQL, [s.replace(/[\\%_]/g, '\\$&')]);
  };
  return omSchedule;
}

const PM_USERS_SQL = `
select u.bubble_id as id, trim(u.name) as name, nullif(trim(u.contact), '') as contact, u.main_department as dept
from public."user" u
where nullif(trim(u.name), '') is not null
  and not coalesce('blocked' = any(u.access_level), false) and coalesce(u.agent_type, '') <> 'block'
order by lower(trim(u.name))`;

// System and inverter from an invoice's package items (product rows), for an invoice row aliased "i"; inverter kW
// from the rating, else the number before "K"/"KW" in its name (e.g. "SAJ R6 12.5KW", "H2-15K").
const PKG_JOINS = `
left join lateral (select sum(pi.qty * pr.solar_output_rating) / 1000.0 as kwp
  from public.package pk cross join lateral unnest(pk.linked_package_item) u(b)
  join public.package_item pi on pi.bubble_id = u.b join public.product pr on pr.bubble_id = pi.product
  where pk.bubble_id = i.linked_package and pr.solar_output_rating > 0) pv on true
left join lateral (select sum(coalesce(pr.inverter_rating::numeric,
      nullif(substring(pr.name from '([0-9]+(?:[.][0-9]+)?)[[:space:]]*[Kk]'), '')::numeric) * coalesce(pi.qty, 1)) as kw,
    string_agg(trim(pr.name) || case when pi.qty > 1 then ' ×' || pi.qty::int else '' end, ' + ' order by pi.sort) as model
  from public.package pk cross join lateral unnest(pk.linked_package_item) u(b)
  join public.package_item pi on pi.bubble_id = u.b join public.product pr on pr.bubble_id = pi.product
  where pk.bubble_id = i.linked_package and pr.name ~* 'inverter') iv on true`;

const PM_CUSTOMERS_SQL = `
select c.customer_id as id, trim(c.name) as name, nullif(trim(c.phone), '') as phone,
  concat_ws(', ', nullif(c.address, ''), nullif(c.postcode, ''), nullif(c.city, ''), nullif(c.state, '')) as addr,
  coalesce(nullif(trim(au.name), ''), nullif(trim(ag.name), ''), nullif(trim(cu.name), '')) as agent,
  round(coalesce(pv.kwp, i.panel_qty * i.panel_rating / 1000.0)::numeric, 2) as kwp,
  round(iv.kw::numeric, 2) as inv_kw, iv.model as inv_model
from public.customer c
left join lateral (select x.panel_qty, x.panel_rating, x.linked_package, x.linked_agent
  from public.invoice x where x.linked_customer = c.customer_id and coalesce(x.is_deleted, false) = false
  order by x.is_latest desc nulls last, x.created_at desc nulls last limit 1) i on true
left join public."user" au on au.bubble_id = i.linked_agent
left join public.agent ag on ag.bubble_id = i.linked_agent
left join public."user" cu on cu.bubble_id = c.created_by
${PKG_JOINS}
where c.name ilike '%' || $1 || '%'
order by (c.name ilike $1 || '%') desc, lower(trim(c.name))
limit 20`;

const OM_SCHEDULE_SQL = `
select t.id, t.title, t.problem_description as detail, t.technician_remark as remark,
  coalesce(nullif(t.status, ''), 'unread') as status, t.created_date as reported, t.modified_date as modified,
  t.images, t.video_url as video, t.link_customer,
  c.name as cust, c.phone, c.email,
  concat_ws(', ', nullif(c.address, ''), nullif(c.postcode, ''), nullif(c.city, ''), nullif(c.state, '')) as addr,
  u.name as agent, i.invoice_number, i.panel_qty, i.panel_rating, i.package_name_snapshot as package,
  round(coalesce(pv.kwp, i.panel_qty * i.panel_rating / 1000.0)::numeric, 2) as kwp,
  round(iv.kw::numeric, 2) as inv_kw, iv.model as inv_model
from public.support_ticket t
left join public.customer c on c.customer_id = t.link_customer
left join public."user" u on u.bubble_id = t.created_by
left join lateral (select x.invoice_number, x.panel_qty, x.panel_rating, x.package_name_snapshot, x.linked_package
  from public.invoice x where x.linked_customer = t.link_customer and coalesce(x.is_deleted, false) = false
  order by x.is_latest desc nulls last, x.created_at desc nulls last limit 1) i on true
${PKG_JOINS}
where coalesce(t.status, '') <> 'deleted'
order by t.created_date desc nulls last, t.id desc`;

module.exports = { parseEnv, hasKeys, createStore, createOmSchedule, COLLECTIONS, KEYS, OM_KEYS };
