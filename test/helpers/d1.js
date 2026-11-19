'use strict';
// Real SQLite behind a minimal D1 API (prepare/bind/first/all/run/batch) with every worker migration applied, plus an in-memory KV.
const fs = require('fs'); const path = require('path'); const Database = require('better-sqlite3');
function d1() {
  const db = new Database(':memory:'); const dir = path.join(__dirname, '..', '..', 'worker', 'migrations');
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) db.exec(fs.readFileSync(path.join(dir, f), 'utf8'));
  const norm = a => a.map(v => v === undefined ? null : typeof v === 'boolean' ? +v : v);
  const mk = sql => { let args = []; const s = {
    bind: (...a) => { args = norm(a); return s; },
    _exec() { const st = db.prepare(sql); if (st.reader) return { rows: st.all(...args) }; const r = st.run(...args); return { meta: { changes: r.changes, last_row_id: Number(r.lastInsertRowid) } }; },
    first: async col => { const st = db.prepare(sql); const row = st.reader ? st.get(...args) : (st.run(...args), null); return row ? (col ? row[col] : row) : null; },
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => { const x = s._exec(); return x.meta ? { meta: x.meta } : { meta: { changes: 0 }, results: x.rows }; } }; return s; };
  return { db, DB: { prepare: mk, batch: async stmts => db.transaction(() => stmts.map(s => { const x = s._exec(); return x.meta ? { meta: x.meta } : { meta: { changes: 0 }, results: x.rows }; }))() } };
}
function kv() { const m = new Map(); return { m, get: async (k, t) => { const v = m.has(k) ? m.get(k) : null; return v && t === 'json' ? JSON.parse(v) : v; }, put: async (k, v) => { m.set(k, String(v)); }, delete: async k => { m.delete(k); }, list: async () => ({ keys: [...m.keys()].map(name => ({ name })) }) }; }
// Cookie-carrying client for app.fetch (CSRF double-submit handled).
function client(app, env, base = 'https://aichef.food') {
  const jar = {}; let csrf = null;
  const call = async (p, { method = 'GET', body } = {}) => {
    const h = { cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ') };
    if (method !== 'GET') { if (!csrf) await call('/api/csrf'); h['x-csrf-token'] = csrf; h.cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '); h['content-type'] = 'application/json'; }
    const r = await app.fetch(new Request(base + p, { method, headers: h, body: body ? JSON.stringify(body) : undefined }), env, { waitUntil() {} });
    for (const c of r.headers.getSetCookie()) { const [kvp] = c.split(';'); const i = kvp.indexOf('='); jar[kvp.slice(0, i)] = kvp.slice(i + 1); }
    if (jar.lp_csrf) csrf = jar.lp_csrf;
    const ct = r.headers.get('content-type') || ''; return { status: r.status, body: ct.includes('json') ? await r.json() : await r.text() };
  };
  return call;
}
module.exports = { d1, kv, client };
