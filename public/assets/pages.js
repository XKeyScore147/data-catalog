/* Overview, Databases, Global Search, Job Center, API Access, Settings. */
(() => {
'use strict';
const { h, sel, field, mount, clear, GET, POST, PUT, PATCH, qs, fmt, badge, toast, fail, errBox, drawer, route, go, pageHead, progressBar, jobProgressText, S, BASE } = window.DC;

// ---------------------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------------------
const SVG = {
  db: '<ellipse cx="12" cy="6" rx="7.5" ry="2.8"/><path d="M4.5 6v12c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8V6M4.5 12c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8"/>',
  table: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M3.5 9.5h17M9.5 9.5v10"/>',
  rows: '<path d="M5 6.5h14M5 12h14M5 17.5h9"/>',
  disk: '<rect x="3.5" y="6" width="17" height="12" rx="2.5"/><circle cx="16.5" cy="12" r="1.3"/><path d="M7 12h5"/>',
};
const svgIcon = k => { const w = document.createElement('span'); w.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${SVG[k]}</svg>`; return w.firstChild; };
const stat = (k, icon, l, v, d, extra) => h('div', { class: 'card stat ' + k }, h('div', { class: 'ic' }, svgIcon(icon)), h('div', { class: 'l' }, l), h('div', { class: 'v' }, v), d ? h('div', { class: 'd' }, d) : null, extra || null);
const initials = n => (n || '?').split(/[\s_\-]+/).filter(Boolean).slice(0, 2).map(w => w[0]).join('').toUpperCase();
const greeting = () => { const hr = new Date().getHours(); return hr < 5 ? 'Working late' : hr < 12 ? 'Good morning' : hr < 17 ? 'Good afternoon' : 'Good evening'; };

route(/^\/overview$/, page => {
  let timer;
  // the portal's main job, first on the page: one box for a mobile number or an email
  const q = h('input', { type: 'search', placeholder: '+91 98765 43210 or name@example.com', 'aria-label': 'Mobile number or email', autocomplete: 'off' });
  const facts = h('div', { class: 'facts' });
  const lookupBox = h('section', { class: 'lookup' },
    h('div', null, h('h2', null, 'Look up a person'),
      h('p', null, 'Search every published database at once by mobile number or email.'),
      h('form', { onsubmit: e => { e.preventDefault(); const v = q.value.trim(); if (v) go(`/search?type=${v.includes('@') ? 'email' : 'mobile'}&value=${encodeURIComponent(v)}`); } },
        q, h('button', { class: 'primary', type: 'submit' }, 'Search')),
      h('div', { class: 'hint' }, 'Numbers without a country code use your default country. Emails match exactly, ignoring case.')),
    facts);
  const body = h('div');
  const load = async () => {
    try {
      const o = await GET('/ui-api/overview');
      const st = o.storage, used = st.disk.used_bytes, total = st.disk.total_bytes;
      mount(facts, h('div', null, 'Searchable databases', h('b', null, fmt.n(o.counts.searchable))),
        h('div', null, 'Records you can search', h('b', null, fmt.n(o.counts.records))),
        h('div', null, 'Jobs running now', h('b', null, fmt.n(o.active_jobs.filter(j => j.status === 'running').length))));
      const colors = ['var(--c1)', 'var(--c3)', 'var(--c2)', 'var(--c4)'];
      const maxRec = Math.max(1, ...o.recent_databases.map(d => +d.records || 0));
      mount(body,
        st.errors.map(e => h('div', { class: 'alert err' }, h('b', null, 'Storage: '), e.message, h('div', { class: 'small' }, 'Fix: ' + e.fix))),
        !o.services.clickhouse ? h('div', { class: 'alert err' }, 'ClickHouse is not reachable. Records, dashboards and search are unavailable. Check: sudo systemctl status clickhouse-server') : null,
        h('div', { class: 'grid g4' },
          stat('k1', 'db', 'Databases', fmt.n(o.counts.databases), h('a', { href: '#/databases' }, 'Browse the catalog')),
          stat('k2', 'table', 'Published tables', fmt.n(o.counts.tables), o.active_jobs.length ? `${o.active_jobs.length} job(s) in progress` : 'Nothing waiting'),
          stat('k3', 'rows', 'Published records', fmt.n(o.counts.records), `${fmt.n(o.counts.searchable)} database(s) in search`),
          stat('k4', 'disk', `Disk used (${st.paths.root})`, total ? fmt.pct(used, total) : '—', `${fmt.bytes(st.disk.free_bytes)} free`,
            h('div', { class: 'hbar', title: `${fmt.bytes(used)} of ${fmt.bytes(total)}` }, h('i', { style: { width: total ? (100 * used / total) + '%' : '0' } })))),
        h('div', { class: 'grid g2 mt' },
          h('div', { class: 'card' }, h('div', { class: 'row mb' }, h('h2', { style: { margin: 0 } }, 'Recent databases'), h('div', { class: 'sp' }), h('a', { href: '#/databases' }, 'View all')),
            o.recent_databases.length ? h('div', { class: 'dblist' }, o.recent_databases.map((d, i) => h('div', { class: 'di' },
              h('div', { class: 'av', style: { background: colors[i % 4] } }, initials(d.name)),
              h('div', { class: 'grow' }, h('a', { class: 'nm', href: `#/db/${encodeURIComponent(d.id)}` }, d.name),
                h('div', { class: 'meta' }, d.import_job ? `Import running (job #${d.import_job})` : `${fmt.n(d.records)} records · ${d.published_at ? 'published ' + fmt.ago(d.published_at) : 'not published yet'}`)),
              d.import_job ? h('span', { class: 'badge b-importing' }, 'importing') : badge(d.status === 'ready' ? 'published' : d.status))))
              : h('div', { class: 'empty' }, 'No databases yet. ', h('a', { href: '#/imports' }, 'Import your first one'))),
          h('div', { class: 'card' }, h('div', { class: 'row mb' }, h('h2', { style: { margin: 0 } }, 'Records by database'), h('div', { class: 'sp' }), h('a', { href: '#/databases' }, 'Databases')),
            o.recent_databases.some(d => +d.records) ? h('div', { class: 'bars' }, [...o.recent_databases].sort((a, b) => b.records - a.records).filter(d => +d.records).map(d =>
              h('div', { class: 'br', title: `${d.name}: ${fmt.n(d.records)} records` }, h('span', null, d.name), h('i', { style: { width: (100 * d.records / maxRec) + '%' } }), h('span', null, fmt.n(d.records)))))
              : h('div', { class: 'empty' }, 'Counts appear here once a database is published.'))),
        h('div', { class: 'grid g2 mt' },
          h('div', { class: 'card' }, h('div', { class: 'row mb' }, h('h2', { style: { margin: 0 } }, 'Active imports & jobs'), h('div', { class: 'sp' }), h('a', { href: '#/jobs' }, 'Job Center')),
            o.active_jobs.length ? h('table', { class: 'tbl' }, h('tbody', null, o.active_jobs.map(j => h('tr', { class: 'click', onclick: () => go('/jobs/' + j.id) },
              h('td', null, badge(j.status)), h('td', null, `#${j.id} `, j.title || j.type, h('div', { class: 'tiny muted' }, jobProgressText({ ...j, percent: null }))),
              h('td', { style: { width: '120px' } }, progressBar({ ...j, percent: j.progress?.total_bytes ? Math.round(100 * (j.progress.bytes || 0) / j.progress.total_bytes) : null })))))) : h('div', { class: 'muted' }, 'Nothing running.')),
          h('div', { class: 'card' }, h('h2', null, 'Failed jobs (7 days)'),
            o.failed_jobs.length ? h('table', { class: 'tbl' }, h('tbody', null, o.failed_jobs.map(j => h('tr', { class: 'click', onclick: () => go('/jobs/' + j.id) },
              h('td', null, `#${j.id} ${j.title || j.type}`, h('div', { class: 'tiny', style: { color: 'var(--red-700)' } }, (j.error || '').slice(0, 160))), h('td', { class: 'nowrap muted' }, fmt.ago(j.finished_at)))))) : h('div', { class: 'muted' }, 'No failures.'))),
        h('div', { class: 'card mt' }, h('h2', null, 'Recent exports'),
          o.recent_exports.length ? h('table', { class: 'tbl cards' }, h('thead', null, h('tr', null, ['Database', 'Format', 'Scope', 'Status', 'Rows', 'Size', 'Created', ''].map(x => h('th', null, x)))),
            h('tbody', null, o.recent_exports.map(e => h('tr', null, h('td', null, h('a', { href: `#/db/${e.database_id}/exports` }, e.database_name)), h('td', null, e.format.toUpperCase()), h('td', null, e.scope),
              h('td', null, badge(e.status)), h('td', { class: 'num' }, fmt.n(e.row_count)), h('td', { class: 'num' }, fmt.bytes(e.size_bytes)), h('td', null, fmt.ago(e.created_at)),
              h('td', null, e.status === 'succeeded' ? h('a', { href: `${BASE}/ui-api/exports/${e.id}/download` }, 'Download') : null))))) : h('div', { class: 'muted' }, 'No exports yet.')),
        h('div', { class: 'small muted mt' }, 'Workers: ', o.services.workers.length ? o.services.workers.map(w => `${w.lease_owner} (${w.jobs} job(s), heartbeat ${fmt.ago(w.last_heartbeat)})`).join(', ') : 'idle or not running'));
    } catch (e) { mount(body, errBox(e)); }
    timer = setTimeout(load, 5000);
  };
  mount(page, pageHead(`${greeting()}, ${S.me.name}`, "Here's what's happening across your catalog."), lookupBox, body);
  load();
  return () => clearTimeout(timer);
});

// ---------------------------------------------------------------------------------------
// Databases catalog
// ---------------------------------------------------------------------------------------
route(/^\/databases$/, (page, _m, params) => {
  const st = { q: params.q || '', source_type: params.source_type || '', tag: params.tag || '', status: params.status || '', page: +params.page || 1 };
  const q = h('input', { placeholder: 'Search databases…', value: st.q, style: { width: '260px' } });
  const body = h('div');
  const filters = h('div', { class: 'row' });
  let facets = null;
  const load = async () => {
    try {
      const r = await GET('/ui-api/databases' + qs({ ...st, per_page: 25 }));
      facets = r.facets;
      mount(filters, q,
        sel([['', 'All sources'], ...r.facets.source_types], st.source_type, { onchange: e => { st.source_type = e.target.value; st.page = 1; load(); } }),
        sel([['', 'All tags'], ...r.facets.tags], st.tag, { onchange: e => { st.tag = e.target.value; st.page = 1; load(); } }),
        sel([['', 'Active'], 'ready', 'importing', 'empty', 'error', 'archived'], st.status, { onchange: e => { st.status = e.target.value; st.page = 1; load(); } }),
        h('span', { class: 'muted' }, `${fmt.n(r.total)} database(s)`));
      const pages = Math.max(1, Math.ceil(r.total / r.per_page));
      mount(body, r.items.length ? h('div', { class: 'tblwrap' }, h('table', { class: 'tbl cards' },
        h('thead', null, h('tr', null, ['Name', 'Source', 'Tags', 'Status', 'Tables', 'Records', 'Search index', 'Last published import'].map(x => h('th', null, x)))),
        h('tbody', null, r.items.map(d => h('tr', { class: 'click', onclick: () => go(`/db/${d.id}`) },
          h('td', null, h('b', null, d.name), h('div', { class: 'tiny muted mono' }, d.id)),
          h('td', null, d.source_type), h('td', null, d.tags.map(t => h('span', { class: 'tag' }, t))),
          h('td', null, badge(d.status), d.active_jobs > 0 ? h('span', { class: 'badge b-running', style: { marginLeft: '4px' } }, 'job running') : null),
          h('td', { class: 'num' }, fmt.n(d.table_count)), h('td', { class: 'num' }, d.record_count != null ? fmt.n(d.record_count) : '—'),
          h('td', null, d.indexed ? h('span', { class: 'badge ok' }, `indexed · ${d.search_fields} field(s)`) : h('span', { class: 'badge' }, d.search_enabled ? 'no search fields' : 'search off')),
          h('td', null, d.version_no ? `v${d.version_no} · ${fmt.date(d.published_at)}` : h('span', { class: 'muted' }, 'never'))))))) :
        h('div', { class: 'card empty' }, 'No databases match. ', h('a', { href: '#/imports' }, 'Import a database')),
        h('div', { class: 'pager' }, h('button', { class: 'sm', disabled: st.page <= 1, onclick: () => { st.page--; load(); } }, '‹ Prev'),
          `Page ${st.page} of ${pages}`, h('button', { class: 'sm', disabled: st.page >= pages, onclick: () => { st.page++; load(); } }, 'Next ›')));
    } catch (e) { mount(body, errBox(e)); }
  };
  let t;
  q.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { st.q = q.value; st.page = 1; load(); }, 250); });
  mount(page, pageHead('Databases', 'Every imported source database with its published version',
    S.me.role !== 'viewer' ? h('button', { class: 'primary', onclick: () => go('/imports') }, '+ Import database') : null), h('div', { class: 'card mb' }, filters), body);
  load();
});

// ---------------------------------------------------------------------------------------
// Global Search
// ---------------------------------------------------------------------------------------
route(/^\/search$/, (page, _m, params) => {
  let type = params.type || 'mobile';
  const value = h('input', { placeholder: '+919876543210', value: params.value || '', class: 'grow', inputmode: 'tel', autocomplete: 'off' });
  const scopeSel = sel([['all', 'All enabled databases']], 'all');
  const country = sel([['', 'Default country'], 'IN', 'US', 'GB', 'AE', 'SA', 'SG', 'AU', 'DE', 'FR', 'PK', 'BD', 'NP', 'LK', 'ID', 'BR', 'ZA', 'NG', 'CA'], '');
  const out = h('div');
  const typeSeg = h('div', { class: 'seg' });
  const renderSeg = () => mount(typeSeg, ['mobile', 'email'].map(t => h('button', { class: t === type ? 'on' : '', type: 'button', onclick: () => { type = t; value.inputMode = t === 'mobile' ? 'tel' : 'email'; value.placeholder = t === 'mobile' ? '+919876543210' : 'orders@example.com'; renderSeg(); } }, t === 'mobile' ? 'Mobile' : 'Email')));
  renderSeg();
  GET('/ui-api/search/databases').then(r => {
    mount(scopeSel, h('option', { value: 'all' }, `All enabled databases (${r.databases.length})`), r.databases.map(d => h('option', { value: d.database_id, selected: params.database_id === d.database_id }, `${d.name} — ${d.identifier_types.join(', ')}`)));
  }).catch(fail);
  let results = [], cursor = null, lastReq = null;
  const run = async more => {
    const req = more ? { ...lastReq, cursor } : { type, value: value.value, scope: scopeSel.value === 'all' ? 'all' : 'database', database_id: scopeSel.value === 'all' ? undefined : scopeSel.value, limit: 50, country: country.value || undefined };
    if (!more) { results = []; lastReq = req; mount(out, h('div', { class: 'muted' }, 'Searching…')); }
    try {
      const r = await POST('/ui-api/search', req);
      results = results.concat(r.results);
      cursor = r.next_cursor;
      renderResults(r);
    } catch (e) { mount(out, errBox(e)); }
  };
  // ---- result rendering: one card per distinct record, a summary of every value seen across them
  const isId = c => /^_?id$|_id$|^_?rid$|^uuid$/i.test(c);
  const ORDER = [/^(full_?)?name$|^first_?name|^last_?name/i, /^f(ather)?_?name$|father|husband|^guardian/i, /address|addr/i, /pin|postal|zip/i,
    /circle|city|district|state|region|operator/i, /e-?mail/i, /mobile|phone|alt|msisdn|contact/i];
  const rank = c => { const i = ORDER.findIndex(re => re.test(c)); return i < 0 ? 99 : i; };
  const empty = v => v == null || v === '' || (Array.isArray(v) && !v.length);
  const show = v => typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v);
  const titleOf = rec => { const k = Object.keys(rec).filter(c => rank(c) === 0 && !empty(rec[c]))[0]; return k ? show(rec[k]) : null; };
  // navigator.clipboard needs https; the portal is usually reached over plain http (LAN / Tailscale), so fall back to a hidden textarea
  const copyText = async (txt, label) => {
    try { await navigator.clipboard.writeText(txt); }
    catch (e) { const ta = h('textarea', { style: { position: 'fixed', opacity: '0' } }); ta.value = txt; document.body.appendChild(ta); ta.select(); const ok = document.execCommand('copy'); ta.remove(); if (!ok) { toast('Copy failed: select the text instead', true); return; } }
    toast(label + ' copied');
  };
  const glance = recs => {
    const cols = {};
    recs.forEach(({ rec, n }) => Object.entries(rec).forEach(([c, v]) => { if (isId(c) || empty(v)) return; const m = (cols[c] ??= new Map()); const k = show(v); m.set(k, (m.get(k) || 0) + n); }));
    const names = Object.keys(cols).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    if (!names.length) return null;
    return h('div', { class: 'card glance mb' }, h('h2', null, 'Everything on file for this ' + (type === 'mobile' ? 'number' : 'address')),
      h('div', { class: 'gl' }, names.map(c => {
        const vals = [...cols[c].entries()].sort((a, b) => b[1] - a[1]);
        return h('div', { class: 'glr' }, h('div', { class: 'gk' }, c, vals.length > 1 ? h('span', { class: 'gn' }, vals.length) : null),
          h('div', { class: 'gv' }, vals.slice(0, 8).map(([v, n]) => h('span', { class: 'gchip', title: `${n} record(s)` }, v, n > 1 ? h('b', null, '×' + n) : null)),
            vals.length > 8 ? h('span', { class: 'muted tiny' }, `+${vals.length - 8} more`) : null));
      })));
  };
  const recCard = (x, n) => {
    const rec = x.record;
    const t = rec && titleOf(rec);
    const head = h('div', { class: 'rch' },
      h('div', { class: 'rct' }, h('b', null, t || 'Record'), h('div', { class: 'tiny muted' }, x.matched_fields.map(f => h('span', { class: 'tag' }, 'matched ' + f)),
        n > 1 ? h('span', { class: 'badge b-running', title: 'Records with exactly the same values were merged' }, `${n} identical copies`) : null,
        h('span', { class: 'mono' }, x.record_id))),
      h('div', { class: 'rca' },
        rec ? h('button', { class: 'sm', type: 'button', onclick: () => copyText(Object.entries(rec).filter(([, v]) => !empty(v)).map(([k, v]) => `${k}: ${show(v)}`).join('\n'), 'Record') }, 'Copy') : null,
        h('button', { class: 'sm', type: 'button', onclick: () => recordDrawer(x.database_id, x.table_id, x.record_id, x.matched_fields) }, 'Details')));
    if (!rec) return h('div', { class: 'card rcard' }, head, h('div', { class: 'muted' }, 'Value: ', (x.stored_values && x.stored_values.length ? x.stored_values : [x.value]).join(', ')));
    const cols = Object.keys(rec).sort((a, b) => rank(a) - rank(b));
    const filled = cols.filter(c => !empty(rec[c])), blank = cols.length - filled.length;
    return h('div', { class: 'card rcard' }, head,
      h('div', { class: 'rgrid' }, filled.map(c => h('div', { class: 'rf' + (x.matched_fields.includes(c) ? ' hit' : '') + (rank(c) === 2 ? ' wide' : '') },
        h('span', null, c), h('div', null, show(rec[c]))))),
      blank ? h('div', { class: 'tiny muted mt' }, `${blank} empty field(s) hidden`) : null);
  };
  const renderResults = r => {
    if (!results.length) { mount(out, h('div', { class: 'card empty' }, `No records found for ${r.normalized} (${r.type}) in ${r.scope === 'all' ? 'enabled databases' : r.database_id}.`)); return; }
    // merge exact duplicates (same table, same values) and keep how many there were
    const groups = {}, uniq = [];
    results.forEach(x => {
      const g = (groups[x.database_id + '|' + x.table] ??= { db: x.database_name, dbid: x.database_id, table: x.table, items: new Map() });
      const key = x.record ? JSON.stringify(Object.entries(x.record).filter(([c]) => !isId(c))) : x.record_id;
      const it = g.items.get(key); if (it) it.n++; else { const v = { x, n: 1 }; g.items.set(key, v); }
    });
    Object.values(groups).forEach(g => g.items.forEach(v => v.x.record && uniq.push({ rec: v.x.record, n: v.n })));
    const distinct = Object.values(groups).reduce((a, g) => a + g.items.size, 0);
    mount(out,
      h('div', { class: 'row mb muted' }, h('span', null, `${results.length}${cursor ? '+' : ''} record(s)`, distinct < results.length ? `, ${distinct} different` : '', ' for '), h('b', null, r.normalized),
        h('button', { class: 'sm', type: 'button', onclick: () => copyText(r.normalized, 'Number') }, 'Copy'), h('span', null, `${r.took_ms} ms`)),
      uniq.length > 1 ? glance(uniq) : null,
      Object.values(groups).map(g => h('div', { class: 'resgroup mb' },
        h('div', { class: 'rgh' }, h('a', { href: `#/db/${g.dbid}` }, g.db), h('span', { class: 'muted' }, '›'), g.table, h('span', { class: 'badge' }, g.items.size)),
        [...g.items.values()].map(v => recCard(v.x, v.n)))),
      cursor ? h('button', { onclick: () => run(true) }, 'Load more') : null);
  };
  const form = h('form', { class: 'card row searchform', onsubmit: e => { e.preventDefault(); run(false); } }, typeSeg, value, scopeSel, country, h('button', { class: 'primary', type: 'submit' }, 'Search'));
  mount(page, pageHead('Global Search', 'Exact mobile / email lookup across published, search-enabled databases you can access'), form, h('div', { class: 'mt' }, out));
  value.focus();
  if (params.value) run(false);
});

async function recordDrawer(dbid, tid, rid, matched = []) {
  const d = drawer('Record ' + rid, h('div', { class: 'muted' }, 'Loading…'));
  try {
    const r = (await GET(`/ui-api/databases/${encodeURIComponent(dbid)}/tables/${tid}/records/${encodeURIComponent(rid)}`)).record;
    mount(d.body, h('div', { class: 'kv mb' }, h('div', null, 'Database'), h('div', null, h('a', { href: `#/db/${r.database_id}` }, r.database_name)),
      h('div', null, 'Table'), h('div', null, r.table), h('div', null, 'Record ID'), h('div', { class: 'mono' }, r.record_id),
      h('div', null, 'Source'), h('div', null, `${r.source}${r.line ? ' line ' + r.line : ''}`), h('div', null, 'Data version'), h('div', null, 'v' + r.version_no)),
      h('table', { class: 'tbl' }, h('tbody', null, r.fields.map(f => h('tr', { style: matched.includes(f.name) ? { background: 'var(--amber-100)' } : null },
        h('td', { class: 'muted', style: { width: '40%' } }, f.name, h('div', { class: 'tiny' }, f.type)), h('td', null, fmt.cell(f.value)))))));
  } catch (e) { mount(d.body, errBox(e)); }
}
window.DC.recordDrawer = recordDrawer;

// ---------------------------------------------------------------------------------------
// Job Center
// ---------------------------------------------------------------------------------------
route(/^\/jobs(?:\/(\d+))?$/, (page, [jid], params) => {
  const st = { status: params.status || '', type: params.type || '', page: 1 };
  const body = h('div');
  let timer, open = null;
  const load = async () => {
    try {
      const r = await GET('/ui-api/jobs' + qs({ ...st, per_page: 30 }));
      mount(body, h('div', { class: 'small muted mb' }, `Concurrency: at most ${r.queue.max_heavy} HDD-heavy job(s) run at once; ${r.queue.queued_heavy} queued. Lightweight jobs (analytics, cleanup, publish) are not limited.`),
        h('div', { class: 'tblwrap' }, h('table', { class: 'tbl cards' },
          h('thead', null, h('tr', null, ['Job', 'Type', 'Database', 'Status', 'Progress', 'Rows', 'Rejected', 'Elapsed', 'Checkpoint', 'Created'].map(x => h('th', null, x)))),
          h('tbody', null, r.items.map(j => h('tr', { class: 'click', onclick: () => openJob(j.id) },
            h('td', null, `#${j.id} `, h('span', { class: 'small' }, j.title)), h('td', null, j.type), h('td', null, j.database_name || '—'),
            h('td', null, badge(j.status), j.stale_lease ? h('div', { class: 'tiny', style: { color: 'var(--amber-700)' } }, 'worker lost; will be resumed') : null,
              j.status === 'queued' && j.attempts > 0 ? h('div', { class: 'tiny muted' }, `retry ${j.attempts}/${j.max_attempts}`) : null),
            h('td', { style: { width: '140px' } }, progressBar(j), h('div', { class: 'tiny muted' }, j.progress?.phase || '')),
            h('td', { class: 'num' }, fmt.n(j.progress?.rows)), h('td', { class: 'num' }, j.progress?.rejected ? fmt.n(j.progress.rejected) : '—'),
            h('td', null, fmt.dur(j.elapsed_seconds)), h('td', { class: 'tiny mono' }, checkpointText(j.checkpoint)), h('td', { class: 'nowrap' }, fmt.ago(j.created_at))))))),
        h('div', { class: 'pager' }, h('button', { class: 'sm', disabled: st.page <= 1, onclick: () => { st.page--; load(); } }, '‹ Prev'), `Page ${st.page} · ${fmt.n(r.total)} jobs`,
          h('button', { class: 'sm', disabled: st.page * 30 >= r.total, onclick: () => { st.page++; load(); } }, 'Next ›')));
    } catch (e) { mount(body, errBox(e)); }
    timer = setTimeout(load, 3000);
  };
  const openJob = id => { if (open) open.close(); open = jobDrawer(id, () => { open = null; if (location.hash.match(/^#\/jobs\/\d+/)) history.replaceState(null, '', '#/jobs'); }); };
  mount(page, pageHead('Job Center', 'Imports, extraction, indexing, analytics refreshes and exports. Jobs keep running when you close the browser.'),
    h('div', { class: 'card row mb' },
      sel([['', 'All statuses'], ['active', 'Active'], 'queued', 'running', 'succeeded', 'failed', 'cancelled'], st.status, { onchange: e => { st.status = e.target.value; st.page = 1; load(); } }),
      sel([['', 'All types'], 'import', 'extract_archive', 'reindex', 'analytics_refresh', 'export', 'restore_dump', 'publish', 'cleanup'], st.type, { onchange: e => { st.type = e.target.value; st.page = 1; load(); } })), body);
  load();
  if (jid) openJob(+jid);
  return () => { clearTimeout(timer); if (open) open.close(); };
});

function checkpointText(c) {
  if (!c || !Object.keys(c).length) return '—';
  if (c.last_chunk) return `file ${c.last_chunk.file_id} chunk ${c.last_chunk.chunk}` + (c.last_chunk.cursor?.line != null ? ` @line ${c.last_chunk.cursor.line}` : '');
  if (c.phase) return c.phase;
  if (c.members_done) return `${c.members_done.length} member(s) extracted`;
  if (c.last_rid) return `rid ${c.last_rid}`;
  return Object.keys(c).join(', ');
}

function jobDrawer(id, onClose) {
  let timer, logsAfter = 0;
  const logsEl = h('div', { class: 'logs' });
  const top = h('div'), filesEl = h('div'), foot = h('div', { class: 'row' });
  const d = drawer(`Job #${id}`, [top, h('h3', { class: 'mt' }, 'Log'), logsEl, filesEl], foot, { wide: true, onClose: () => { clearTimeout(timer); onClose && onClose(); } });
  const refresh = async () => {
    try {
      const r = await GET(`/ui-api/jobs/${id}?logs_after=${logsAfter}`);
      const j = r.job;
      r.logs.forEach(l => { logsEl.appendChild(h('div', { class: l.level }, `${new Date(l.ts).toLocaleTimeString()}  ${l.message}`)); logsAfter = l.id; });
      if (r.logs.length) logsEl.scrollTop = logsEl.scrollHeight;
      const res = j.result || {};
      mount(top, h('div', { class: 'row mb' }, badge(j.status), h('b', null, j.title || j.type), j.database_name ? h('a', { href: `#/db/${j.database_id}` }, j.database_name) : null),
        progressBar(j), h('div', { class: 'small muted mb' }, jobProgressText(j)),
        j.error ? h('div', { class: 'alert err' }, j.error) : null,
        j.stale_lease ? h('div', { class: 'alert warn' }, 'The worker holding this job stopped heartbeating. Another worker (or the restarted one) will resume it from the latest checkpoint.') : null,
        h('div', { class: 'kv' },
          h('div', null, 'Type'), h('div', null, j.type), h('div', null, 'Attempts'), h('div', null, `${j.attempts} / ${j.max_attempts}`),
          h('div', null, 'Worker'), h('div', null, j.lease_owner || '—'), h('div', null, 'Last heartbeat'), h('div', null, fmt.ago(j.heartbeat_at)),
          h('div', null, 'Created'), h('div', null, fmt.date(j.created_at)), h('div', null, 'Started'), h('div', null, fmt.date(j.started_at)),
          h('div', null, 'Finished'), h('div', null, fmt.date(j.finished_at)), h('div', null, 'Elapsed'), h('div', null, fmt.dur(j.elapsed_seconds)),
          h('div', null, 'Rows processed'), h('div', null, fmt.n(j.progress?.rows)), h('div', null, 'Bytes processed'), h('div', null, j.progress?.bytes != null ? fmt.bytes(j.progress.bytes) + (j.progress.total_bytes ? ' of ' + fmt.bytes(j.progress.total_bytes) : '') : '—'),
          h('div', null, 'Rejected rows'), h('div', null, fmt.n(j.progress?.rejected || 0), r.stored_rejects ? ` (${r.stored_rejects} stored with reasons)` : ''),
          h('div', null, 'Latest checkpoint'), h('div', { class: 'mono small' }, JSON.stringify(j.checkpoint?.last_chunk || j.checkpoint || {})),
          Object.keys(res).length ? [h('div', null, 'Result'), h('div', { class: 'mono small' }, JSON.stringify(res))] : null));
      if (j.type === 'restore_dump' && res.connection_id) top.appendChild(h('div', { class: 'alert ok mt' }, `Staging instance ready as connection #${res.connection_id}. `, h('a', { href: `#/imports?connection_id=${res.connection_id}` }, 'Continue in the import wizard →')));
      if (j.type === 'extract_archive' && j.status === 'succeeded') top.appendChild(h('div', { class: 'alert ok mt' }, `Extracted ${res.files} file(s) to ${res.dest}. `, h('a', { href: `#/imports?path=${encodeURIComponent(res.dest)}` }, 'Map the extracted files →')));
      mount(filesEl, r.files.length ? [h('h3', { class: 'mt' }, 'Files / sources'), h('div', { class: 'tblwrap' }, h('table', { class: 'tbl' },
        h('thead', null, h('tr', null, ['#', 'Source', 'Table', 'Status', 'Committed rows', 'Rejected', 'Chunks', 'Progress'].map(x => h('th', null, x)))),
        h('tbody', null, r.files.map((f, i) => h('tr', null, h('td', null, i + 1), h('td', { class: 'mono small' }, f.path.split('/').pop()), h('td', null, f.table_name), h('td', null, badge(f.status)),
          h('td', { class: 'num' }, fmt.n(f.rows_committed)), h('td', { class: 'num' }, fmt.n(f.rows_rejected)), h('td', { class: 'num' }, f.next_chunk),
          h('td', null, f.size_bytes ? fmt.pct(f.bytes_done, f.size_bytes) : '—'))))))] : null);
      mount(foot, j.actions.download && r.export ? h('a', { class: 'btn primary', href: `${BASE}/ui-api/exports/${r.export.id}/download` }, 'Download') : null,
        j.type === 'restore_dump' && j.status === 'succeeded' ? h('button', { onclick: () => POST(`/ui-api/jobs/${id}/stop-staging`).then(x => toast('Stop queued as job #' + x.job_id)).catch(fail) }, 'Stop staging instance') : null,
        j.actions.retry ? h('button', { onclick: () => POST(`/ui-api/jobs/${id}/retry`).then(x => { toast('Retry queued as job #' + x.job_id); }).catch(fail) }, 'Retry') : null,
        j.actions.cancel ? h('button', { class: 'danger', onclick: () => confirm('Cancel this job? A staged import version is discarded; the published version stays active.') && POST(`/ui-api/jobs/${id}/cancel`).then(() => toast('Cancellation requested')).catch(fail) }, 'Cancel') : null);
      if (['queued', 'running', 'cancelling'].includes(j.status)) timer = setTimeout(refresh, 2000);
    } catch (e) { mount(top, errBox(e)); }
  };
  refresh();
  return d;
}
window.DC.jobDrawer = jobDrawer;

// ---------------------------------------------------------------------------------------
// API Access
// ---------------------------------------------------------------------------------------
route(/^\/api$/, page => {
  const keysEl = h('div'), logsEl = h('div'), tester = h('div');
  let dbs = [];
  const loadKeys = async () => {
    try {
      const r = await GET('/ui-api/api-keys');
      mount(keysEl, r.keys.length ? h('table', { class: 'tbl cards' }, h('thead', null, h('tr', null, ['Name', 'Key', 'Databases', 'Rate limit', 'Requests 24h', 'Last used', 'Status', ''].map(x => h('th', null, x)))),
        h('tbody', null, r.keys.map(k => h('tr', null, h('td', null, k.name, h('div', { class: 'tiny muted' }, 'by ' + (k.created_by || '—') + ' · ' + fmt.date(k.created_at))),
          h('td', { class: 'mono' }, k.key_prefix + '_…'), h('td', null, k.all_databases ? h('span', { class: 'badge warn' }, 'all databases') : k.databases.map(d => h('span', { class: 'tag' }, d))),
          h('td', null, `${k.rate_limit_per_minute}/min`), h('td', { class: 'num' }, fmt.n(k.requests_24h)), h('td', null, fmt.ago(k.last_used_at)),
          h('td', null, k.revoked_at ? h('span', { class: 'badge err' }, 'revoked') : h('span', { class: 'badge ok' }, 'active')),
          h('td', { class: 'nowrap' }, !k.revoked_at ? [h('button', { class: 'sm', onclick: () => keyForm(k) }, 'Permissions'), ' ',
            h('button', { class: 'sm danger', onclick: () => confirm(`Revoke ${k.name}? Clients using it stop working immediately.`) && POST(`/ui-api/api-keys/${k.id}/revoke`).then(loadKeys).catch(fail) }, 'Revoke')] : null))))) :
        h('div', { class: 'muted' }, 'No API keys yet.'));
    } catch (e) { mount(keysEl, errBox(e)); }
  };
  const loadLogs = async () => {
    try {
      const r = await GET('/ui-api/api-logs');
      const s = r.stats_24h;
      mount(logsEl, h('div', { class: 'small muted mb' }, `Last 24h: ${fmt.n(s.n)} requests · avg ${fmt.n(s.avg_ms)} ms · p95 ${fmt.n(Math.round(s.p95_ms || 0))} ms · ${fmt.n(s.errors)} errors. Raw search values are never logged.`),
        h('div', { class: 'tblwrap', style: { maxHeight: '360px' } }, h('table', { class: 'tbl cards' }, h('thead', null, h('tr', null, ['Time', 'Caller', 'Request', 'Type', 'Scope', 'Database', 'Status', 'Results', 'ms'].map(x => h('th', null, x)))),
          h('tbody', null, r.logs.map(l => h('tr', null, h('td', { class: 'nowrap' }, fmt.date(l.ts)), h('td', null, l.key_prefix ? h('span', { class: 'mono' }, l.key_prefix) : 'user ' + (l.username || '')),
            h('td', { class: 'mono' }, `${l.method} ${l.path}`), h('td', null, l.search_type || ''), h('td', null, l.scope || ''), h('td', null, l.database_id || ''),
            h('td', null, h('span', { class: 'badge ' + (l.status < 400 ? 'ok' : 'err'), title: l.error || '' }, l.status)), h('td', { class: 'num' }, fmt.n(l.result_count)), h('td', { class: 'num' }, l.duration_ms)))))));
    } catch (e) { mount(logsEl, errBox(e)); }
  };
  const keyForm = (k) => {
    const name = h('input', { value: k?.name || '', disabled: !!k });
    const all = h('input', { type: 'checkbox', checked: k?.all_databases });
    const limit = h('input', { type: 'number', value: k?.rate_limit_per_minute || 120, min: 1, style: { width: '100px' } });
    const boxes = dbs.map(d => h('label', { class: 'row' }, h('input', { type: 'checkbox', value: d.id, checked: k?.databases?.includes(d.id) }), d.name, h('span', { class: 'tiny muted mono' }, d.id)));
    const dd = drawer(k ? `Permissions: ${k.name}` : 'Create API key', h('div', { class: 'form' }, field('Name', name), field('Rate limit (requests / minute)', limit),
      h('label', { class: 'row' }, all, 'All databases (current and future)'), h('div', null, h('h3', null, 'Database permissions'), h('div', { class: 'fileList', style: { padding: '6px' } }, boxes))),
      [h('button', { class: 'primary', onclick: async () => {
        const body = { name: name.value, all_databases: all.checked, rate_limit_per_minute: +limit.value, databases: boxes.map(b => b.querySelector('input')).filter(i => i.checked).map(i => i.value) };
        try {
          if (k) { await PATCH(`/ui-api/api-keys/${k.id}`, body); dd.close(); loadKeys(); return; }
          const r = await POST('/ui-api/api-keys', body);
          dd.close(); loadKeys();
          drawer('API key created', h('div', null, h('div', { class: 'alert warn' }, r.notice), h('pre', { class: 'code' }, r.key),
            h('button', { class: 'mt', onclick: () => navigator.clipboard?.writeText(r.key).then(() => toast('Copied')) }, 'Copy key')));
          testerKey.value = r.key;
        } catch (e) { fail(e); }
      } }, k ? 'Save' : 'Create key')]);
  };
  // tester
  const testerKey = h('input', { placeholder: 'dck_… (empty = use your browser session)', style: { width: '100%' }, class: 'mono' });
  const tType = sel(['mobile', 'email'], 'mobile'), tValue = h('input', { value: '+919876543210' }), tScope = sel(['all', 'database'], 'all'),
    tDb = sel([['', '—']], ''), tLimit = h('input', { type: 'number', value: 25, style: { width: '70px' } }), tCursor = h('input', { placeholder: 'cursor (optional)' }),
    tRecord = h('input', { type: 'checkbox', checked: true });
  // picking a database means "search only that database"; "all" hides the picker
  const syncScope = () => { tDb.style.display = tScope.value === 'database' ? '' : 'none'; };
  tScope.addEventListener('change', () => { syncScope(); updCurl(); });
  tDb.addEventListener('change', () => { if (tDb.value) tScope.value = 'database'; syncScope(); updCurl(); });
  tRecord.addEventListener('change', () => updCurl());
  const tEndpoint = sel([['POST /api/v1/search', 'POST /api/v1/search'], ['GET /api/v1/databases', 'GET /api/v1/databases']], 'POST /api/v1/search');
  const resEl = h('div'), curlEl = h('pre', { class: 'code' });
  const body = () => { const b = { type: tType.value, value: tValue.value, scope: tScope.value, limit: +tLimit.value || 25 }; if (!tRecord.checked) b.include_record = false; if (tScope.value === 'database') b.database_id = tDb.value; if (tCursor.value) b.cursor = tCursor.value; return b; };
  const updCurl = () => {
    const url = location.origin + BASE + (tEndpoint.value.includes('search') ? '/api/v1/search' : '/api/v1/databases');
    const key = testerKey.value || '<YOUR_API_KEY>';
    curlEl.textContent = tEndpoint.value.startsWith('POST')
      ? `curl -s -X POST '${url}' \\\n  -H 'Authorization: Bearer ${key}' \\\n  -H 'Content-Type: application/json' \\\n  -d '${JSON.stringify(body())}'`
      : `curl -s '${url}' \\\n  -H 'Authorization: Bearer ${key}'`;
  };
  [tType, tValue, tScope, tDb, tLimit, tCursor, testerKey, tEndpoint].forEach(el => el.addEventListener('input', updCurl));
  const send = async () => {
    const isSearch = tEndpoint.value.startsWith('POST');
    const headers = { 'Content-Type': 'application/json' };
    if (testerKey.value) headers.Authorization = 'Bearer ' + testerKey.value; else headers['X-CSRF-Token'] = S.csrf;
    const t0 = performance.now();
    const r = await fetch(BASE + (isSearch ? '/api/v1/search' : '/api/v1/databases'), { method: isSearch ? 'POST' : 'GET', headers, body: isSearch ? JSON.stringify(body()) : undefined, credentials: testerKey.value ? 'omit' : 'same-origin' });
    const txt = await r.text();
    let pretty = txt; try { pretty = JSON.stringify(JSON.parse(txt), null, 2); } catch (e) {}
    mount(resEl, h('div', { class: 'row mb' }, h('span', { class: 'badge ' + (r.ok ? 'ok' : 'err') }, `HTTP ${r.status}`), h('span', { class: 'muted' }, `${Math.round(performance.now() - t0)} ms round trip`)), h('pre', { class: 'code', style: { maxHeight: '420px' } }, pretty));
    loadLogs();
  };
  mount(tester, h('div', { class: 'form' }, field('API key', testerKey), h('div', { class: 'row' }, tEndpoint), h('div', { class: 'row' }, tType, tValue, tScope, tDb, field('limit', tLimit), tCursor, h('label', { class: 'row' }, tRecord, ' include full record')),
    h('div', { class: 'row' }, h('button', { class: 'primary', onclick: () => send().catch(fail) }, 'Send request'))), h('h3', { class: 'mt' }, 'cURL'), curlEl, h('h3', { class: 'mt' }, 'Response'), resEl);
  GET('/ui-api/databases?per_page=200').then(r => { dbs = r.items; mount(tDb, r.items.map(d => h('option', { value: d.id }, d.name ? `${d.name} (${d.id})` : d.id))); syncScope(); updCurl(); }).catch(fail);
  updCurl();
  mount(page, pageHead('API Access', h('span', null, 'REST endpoint: ', h('code', null, location.origin + BASE + '/api/v1/search')), h('button', { class: 'primary', onclick: () => keyForm(null) }, '+ Create API key')),
    h('div', { class: 'card' }, h('h2', null, 'API keys'), keysEl),
    h('div', { class: 'grid g2 mt' }, h('div', { class: 'card' }, h('h2', null, 'API tester'), tester),
      h('div', { class: 'card' }, h('h2', null, 'Contract'), h('pre', { class: 'code' }, apiDoc()))),
    h('div', { class: 'card mt' }, h('h2', null, 'Request log'), logsEl));
  loadKeys(); loadLogs();
});

const apiDoc = () => `POST /api/v1/search
Authorization: Bearer <key>
{
  "type": "mobile" | "email",
  "value": "+919876543210",
  "scope": "all" | "database",
  "database_id": "db_sales_history",   // required when scope = database
  "limit": 25,                          // 1..100
  "cursor": "<next_cursor>",            // optional
  "country": "IN",                      // optional, local numbers
  "include_record": true                // default: full row per result
}
200 → {"type","normalized","scope","database_id",
       "results":[{"database_id","database_name","table",
                   "record_id","matched_fields":[..],"value","stored_values":[..],
                   "record":{"<column>": value, …}}],
       "next_cursor": null | "…", "took_ms"}
A valid search with no matches returns "results": [].
Errors: 401 bad/revoked key · 404 database not permitted
        422 invalid input · 429 rate limit (Retry-After)

GET /api/v1/databases → {"databases":[{"database_id","name",
       "version_no","published_at","identifier_types"}]}`;

// ---------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------
route(/^\/settings$/, page => {
  const load = async () => {
    try {
      const [st, us, dbr] = await Promise.all([GET('/ui-api/settings'), GET('/ui-api/users'), GET('/ui-api/databases?per_page=200')]);
      const s = st.settings;
      const country = sel(st.countries, s.default_phone_country), heavy = h('input', { type: 'number', min: 1, max: 16, value: s.worker_max_heavy_jobs, style: { width: '80px' } }),
        xlsx = h('input', { type: 'number', value: s.export_xlsx_max_rows, style: { width: '120px' } }), ret = h('input', { type: 'number', min: 1, max: 10, value: s.version_retention, style: { width: '80px' } });
      const stor = st.storage;
      mount(page, pageHead('Settings', 'Storage, search defaults, theme, WhatsApp notifications, users and roles'),
        h('div', { class: 'grid g2' },
          h('div', { class: 'card' }, h('h2', null, 'Storage paths'), stor.errors.map(e => h('div', { class: 'alert err' }, e.message, h('div', { class: 'small' }, 'Fix: ' + e.fix))),
            h('div', { class: 'kv' }, Object.entries(st.paths).map(([k, v]) => [h('div', null, k), h('div', { class: 'mono' }, v)]),
              h('div', null, 'Mount check'), h('div', null, st.env.DATA_REQUIRE_MOUNT ? (stor.mounted ? h('span', { class: 'badge ok' }, 'mounted · ' + stor.mount_source) : h('span', { class: 'badge err' }, 'not mounted')) : h('span', { class: 'badge warn' }, 'disabled (development)')),
              h('div', null, 'Expected device'), h('div', null, st.env.DATA_DEVICE || 'any (mount point only)'),
              h('div', null, 'Free space'), h('div', null, `${fmt.bytes(stor.disk.free_bytes)} (minimum ${st.env.DATA_MIN_FREE_GB} GiB)`)),
            h('div', { class: 'small muted mt' }, 'Paths are configured in .env (DATA_*) and read by both the portal and the workers.')),
          h('div', { class: 'card form' }, h('h2', null, 'Defaults & limits'),
            field('Default phone country', country, 'Used for local-format numbers when neither the field nor the database sets a country'),
            field('Max concurrent HDD-heavy jobs', heavy, 'Imports, extraction, indexing and exports; the rest of the capacity stays free for interactive queries'),
            field('XLSX export row limit', xlsx), field('Versions retained per database (incl. published)', ret),
            h('div', { class: 'small muted' }, `Worker slots per process: ${st.env.WORKER_SLOTS} · rows per committed chunk: ${fmt.n(st.env.IMPORT_CHUNK_ROWS)} (.env)`),
            h('div', null, h('button', { class: 'primary', onclick: () => PUT('/ui-api/settings', { default_phone_country: country.value, worker_max_heavy_jobs: +heavy.value, export_xlsx_max_rows: +xlsx.value, version_retention: +ret.value }).then(() => toast('Settings saved')).catch(fail) }, 'Save')))),
        themeCard(s.theme), whatsappCard(s.whatsapp),
        h('div', { class: 'card mt' }, h('div', { class: 'row mb' }, h('h2', { style: { margin: 0 } }, 'Users and roles'), h('div', { class: 'sp' }), h('button', { onclick: () => userForm(null, dbr.items) }, '+ Add user')),
          h('div', { class: 'small muted mb' }, 'Admins see every database and hidden columns. Analysts and viewers see only granted databases; viewers cannot import, edit or export.'),
          h('table', { class: 'tbl cards' }, h('thead', null, h('tr', null, ['User', 'Role', 'Databases', 'Last login', 'Status', ''].map(x => h('th', null, x)))),
            h('tbody', null, us.users.map(u => h('tr', null, h('td', null, u.username, h('div', { class: 'tiny muted' }, u.display_name)), h('td', null, u.role),
              h('td', null, u.role === 'admin' ? h('span', { class: 'muted' }, 'all') : u.databases.map(d => h('span', { class: 'tag' }, d.database_id + (d.can_export ? '' : ' (no export)')))),
              h('td', null, fmt.ago(u.last_login_at)), h('td', null, u.is_active ? h('span', { class: 'badge ok' }, 'active') : h('span', { class: 'badge' }, 'disabled')),
              h('td', null, h('button', { class: 'sm', onclick: () => userForm(u, dbr.items) }, 'Edit'))))))));
    } catch (e) { mount(page, errBox(e)); }
  };
  // ---------------- theme ----------------
  const themeCard = saved => {
    const t = { preset: saved.preset, overrides: { ...saved.overrides } };
    const presetBox = h('div', { class: 'themes' }), colorBox = h('div', { class: 'colors' });
    const LABELS = { bar: 'Menu bar', bar2: 'Menu bar (gradient end)', accent: 'Buttons and links', hero1: 'Lookup box (start)', hero2: 'Lookup box (end)',
      herobtn: 'Search button', c1: 'Tile colour 1', c2: 'Tile colour 2', c3: 'Tile colour 3', c4: 'Tile colour 4' };
    const CSSVAR = { bar: '--bar1', bar2: '--bar2', accent: '--accent', hero1: '--hero1', hero2: '--hero2', herobtn: '--herobtn', c1: '--c1', c2: '--c2', c3: '--c3', c4: '--c4' };
    const NAMES = { sunrise: 'Sunrise', ocean: 'Ocean', candy: 'Candy', fresh: 'Fresh' };
    const ink = hex => { const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
      const l = .2126 * c[0] + .7152 * c[1] + .0722 * c[2]; return 1.05 / (l + .05) >= (l + .05) / .05 ? '#ffffff' : '#1a1325'; };
    const toHex = v => { const m = String(v).trim().match(/^#([0-9a-f]{6})$/i); if (m) return '#' + m[1].toLowerCase();
      const c = document.createElement('canvas').getContext('2d'); c.fillStyle = v; return /^#[0-9a-f]{6}$/i.test(c.fillStyle) ? c.fillStyle : '#888888'; };
    const apply = () => {   // live preview on this page; Save makes it permanent for everyone
      const b = document.body; b.dataset.theme = t.preset; b.removeAttribute('style');
      Object.entries(t.overrides).forEach(([k, v]) => b.style.setProperty(CSSVAR[k], v));
      if (t.overrides.bar) { b.style.setProperty('--bartext', ink(t.overrides.bar)); b.style.setProperty('--barpill', ink(t.overrides.bar) === '#ffffff' ? 'rgba(255,255,255,.22)' : 'rgba(0,0,0,.07)'); if (!t.overrides.bar2) b.style.setProperty('--bar2', t.overrides.bar); }
      if (t.overrides.hero1 || t.overrides.hero2) b.style.setProperty('--herom', 'color-mix(in srgb,var(--hero1),var(--hero2))');
      if (t.overrides.herobtn) b.style.setProperty('--herobtntext', ink(t.overrides.herobtn));
    };
    const renderPresets = () => mount(presetBox, Object.keys(NAMES).map(p => {
      return h('button', { type: 'button', 'data-sw': p, class: 'themecard' + (t.preset === p ? ' on' : ''), 'aria-pressed': String(t.preset === p), onclick: () => { t.preset = p; t.overrides = {}; apply(); renderPresets(); renderColors(); } },
        h('div', { class: 'sw-bar' }), h('div', { class: 'sw-hero' }), h('div', { class: 'sw-dots' }, [1, 2, 3, 4].map(i => h('i', { style: { background: `var(--c${i})` } }))),
        h('span', { class: 'nm' }, NAMES[p]));
    }));
    const renderColors = () => {
      const cs = getComputedStyle(document.body);
      mount(colorBox, Object.keys(LABELS).map(k => {
        const inp = h('input', { type: 'color', value: toHex(t.overrides[k] || cs.getPropertyValue(CSSVAR[k])), 'aria-label': LABELS[k],
          oninput: e => { t.overrides[k] = e.target.value; apply(); } });
        return h('label', null, inp, LABELS[k]);
      }));
    };
    const card = h('div', { class: 'card mt' }, h('div', { class: 'row mb' }, h('h2', { style: { margin: 0 } }, 'Theme'), h('div', { class: 'sp' }),
        h('button', { type: 'button', onclick: () => { t.overrides = {}; apply(); renderColors(); } }, 'Reset colours'),
        h('button', { class: 'primary', type: 'button', onclick: () => PUT('/ui-api/settings', { theme: t }).then(() => toast('Theme saved for everyone')).catch(fail) }, 'Save theme')),
      h('div', { class: 'small muted mb' }, 'Pick a starting theme, then fine-tune any colour. Changes preview here straight away; Save applies them for every user, including the sign-in page.'),
      presetBox, h('h3', { class: 'mt' }, 'Colours'), colorBox);
    renderPresets(); renderColors();
    return card;
  };

  // ---------------- WhatsApp ----------------
  const whatsappCard = w => {
    const on = h('input', { type: 'checkbox', checked: !!w.enabled });
    const pnid = h('input', { value: w.phone_number_id || '', placeholder: 'e.g. 106540352242922', inputmode: 'numeric' });
    const token = h('input', { type: 'password', autocomplete: 'new-password', placeholder: w.token_set ? 'Saved. Leave empty to keep it' : 'Permanent access token (system user)' });
    const ver = h('input', { value: w.api_version || 'v23.0', style: { width: '100px' } });
    const mode = sel([['template', 'Approved template (works any time)'], ['text', 'Plain text (only within 24 h of their last message)']], w.mode || 'template');
    const tname = h('input', { value: w.template_name || '', placeholder: 'e.g. import_finished' });
    const tlang = h('input', { value: w.template_lang || 'en', style: { width: '100px' }, placeholder: 'en / en_US' });
    const tparams = sel([[0, 'none'], [1, '1'], [2, '2'], [3, '3'], [4, '4'], [5, '5']], w.template_params ?? 5);
    const recips = h('textarea', { rows: 3, placeholder: '+919876543210\n+919812345678', style: { fontFamily: 'var(--font)', fontSize: '14px' } }, (w.recipients || []).join('\n'));
    const okEv = h('input', { type: 'checkbox', checked: w.on_success !== false }), failEv = h('input', { type: 'checkbox', checked: w.on_failure !== false });
    const result = h('div', { class: 'waresult' });
    const tplBox = h('div', { class: 'form' }, h('div', { class: 'row' }, field('Template name', tname), field('Language code', tlang), field('Body variables used', tparams)),
      h('div', { class: 'alert info small' }, h('b', null, 'Template body variables, in this order: '), '{{1}} database name, {{2}} result (completed / failed), {{3}} rows imported, {{4}} rows rejected, {{5}} time taken. ',
        'Example body: "Import {{2}}: {{1}}. Rows imported: {{3}}, rejected: {{4}}, time: {{5}}." Create it in WhatsApp Manager → Message templates (category Utility) and wait for approval.'));
    const syncMode = () => { tplBox.style.display = mode.value === 'template' ? '' : 'none'; };
    mode.addEventListener('change', syncMode); syncMode();
    const body = clear => ({ whatsapp: { enabled: on.checked, phone_number_id: pnid.value, token: token.value, clear_token: clear, api_version: ver.value, mode: mode.value,
      template_name: tname.value, template_lang: tlang.value, template_params: +tparams.value, recipients: recips.value.split(/[\n,;]+/).map(x => x.trim()).filter(Boolean),
      on_success: okEv.checked, on_failure: failEv.checked } });
    const save = async () => { await PUT('/ui-api/settings', body(false)); token.value = ''; token.placeholder = 'Saved. Leave empty to keep it'; toast('WhatsApp settings saved'); };
    const test = async () => {
      try {
        await save();
        mount(result, h('span', { class: 'muted' }, 'Sending…'));
        const r = await POST('/ui-api/settings/whatsapp/test');
        if (r.error) throw new Error(r.error);
        mount(result, (r.results || []).map(x => h('div', { class: 'alert ' + (x.ok ? 'ok' : 'err') }, h('b', null, x.to + ': '), x.ok ? 'Sent. ' : 'Not sent. ', x.detail)));
      } catch (e) { mount(result, h('div', { class: 'alert err' }, e.message)); }
    };
    return h('div', { class: 'card mt form' }, h('div', { class: 'row' }, h('h2', { style: { margin: 0 } }, 'WhatsApp notifications'), h('div', { class: 'sp' }),
        h('label', { class: 'row' }, on, h('b', null, 'Send notifications'))),
      h('div', { class: 'small muted' }, 'Get a WhatsApp message when an import finishes. Uses the WhatsApp Cloud API directly from this server (Meta for Developers → your app → WhatsApp → API setup).'),
      h('div', { class: 'grid g2' }, field('Phone number ID', pnid, 'The ID of your business sender number, not the number itself'),
        field('Access token', token, 'Stored encrypted on this server and never shown again')),
      h('div', { class: 'row' }, field('Graph API version', ver), field('Message type', mode)),
      tplBox,
      field('Recipients', recips, 'International format, one per line (up to 20). Each person must have WhatsApp.'),
      h('div', { class: 'row' }, h('span', { class: 'muted small' }, 'Notify when an import:'), h('label', { class: 'row' }, okEv, 'completes'), h('label', { class: 'row' }, failEv, 'fails')),
      h('div', { class: 'row' }, h('button', { class: 'primary', type: 'button', onclick: () => save().catch(fail) }, 'Save'),
        h('button', { type: 'button', onclick: test }, 'Save and send a test message'),
        w.token_set ? h('button', { class: 'link', type: 'button', onclick: () => confirm('Remove the saved access token?') && PUT('/ui-api/settings', body(true)).then(() => { toast('Token removed'); load(); }).catch(fail) }, 'Remove saved token') : null),
      result);
  };

  const userForm = (u, dbs) => {
    const un = h('input', { value: u?.username || '', disabled: !!u }), dn = h('input', { value: u?.display_name || '' }), pw = h('input', { type: 'password', placeholder: u ? 'leave empty to keep' : 'min. 8 characters' });
    const role = sel(['viewer', 'analyst', 'admin'], u?.role || 'viewer'), active = h('input', { type: 'checkbox', checked: u ? u.is_active : true });
    const grants = dbs.map(d => { const g = u?.databases.find(x => x.database_id === d.id); return { d, on: h('input', { type: 'checkbox', checked: !!g }), exp: h('input', { type: 'checkbox', checked: g ? g.can_export : true }) }; });
    const dd = drawer(u ? 'Edit ' + u.username : 'Add user', h('div', { class: 'form' }, field('Username', un), field('Display name', dn), field('Password', pw), field('Role', role), h('label', { class: 'row' }, active, 'Active'),
      h('h3', null, 'Database access (analysts & viewers)'), h('table', { class: 'tbl' }, h('thead', null, h('tr', null, h('th', null, 'Database'), h('th', null, 'Access'), h('th', null, 'Export'))),
        h('tbody', null, grants.map(g => h('tr', null, h('td', null, g.d.name), h('td', null, g.on), h('td', null, g.exp)))))),
      [h('button', { class: 'primary', onclick: async () => {
        const body = { username: un.value, display_name: dn.value, password: pw.value || undefined, role: role.value, is_active: active.checked,
          databases: grants.filter(g => g.on.checked).map(g => ({ database_id: g.d.id, can_export: g.exp.checked })) };
        try { u ? await PUT('/ui-api/users/' + u.id, body) : await POST('/ui-api/users', body); dd.close(); load(); toast('Saved'); } catch (e) { fail(e); }
      } }, 'Save')]);
  };
  load();
});
})();
