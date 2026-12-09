/* Overview, Databases, Global Search, Job Center, API Access, Settings. */
(() => {
'use strict';
const { h, sel, field, mount, clear, GET, POST, PUT, PATCH, qs, fmt, badge, toast, fail, errBox, drawer, route, go, pageHead, progressBar, jobProgressText, S, BASE } = window.DC;

// ---------------------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------------------
route(/^\/overview$/, page => {
  let timer;
  // the portal's main job, first on the page: one box for a mobile number or an email
  const q = h('input', { type: 'search', placeholder: 'Mobile number or email, e.g. +91 98765 43210', 'aria-label': 'Mobile number or email', autocomplete: 'off' });
  const lookupBox = h('section', { class: 'lookup' }, h('h2', null, 'Look up a person'),
    h('p', null, 'Searches every published database you have access to.'),
    h('form', { onsubmit: e => { e.preventDefault(); const v = q.value.trim(); if (v) go(`/search?type=${v.includes('@') ? 'email' : 'mobile'}&value=${encodeURIComponent(v)}`); } },
      q, h('button', { class: 'primary', type: 'submit' }, 'Search')),
    h('div', { class: 'hint' }, 'Numbers without a country code use your default country. Emails are matched exactly, ignoring case.'));
  const load = async () => {
    try {
      const o = await GET('/ui-api/overview');
      const st = o.storage;
      const used = st.disk.used_bytes, total = st.disk.total_bytes;
      mount(body,
        st.errors.map(e => h('div', { class: 'alert err' }, h('b', null, 'Storage: '), e.message, h('div', { class: 'small' }, 'Fix: ' + e.fix))),
        !o.services.clickhouse ? h('div', { class: 'alert err' }, 'ClickHouse is not reachable. Records, dashboards and search are unavailable. Check: sudo systemctl status clickhouse-server') : null,
        h('div', { class: 'grid g4' },
          stat('Databases', fmt.n(o.counts.databases), h('a', { href: '#/databases' }, 'Browse catalog')),
          stat('Tables (published)', fmt.n(o.counts.tables)),
          stat('Records (published)', fmt.n(o.counts.records)),
          h('div', { class: 'card stat' }, h('div', { class: 'l' }, `HDD usage (${st.paths.root})`),
            h('div', { class: 'v' }, total ? fmt.pct(used, total) : '—'),
            h('div', { class: 'hbar' }, h('i', { style: { width: total ? (100 * used / total) + '%' : '0' } })),
            h('div', { class: 'small muted' }, `${fmt.bytes(used)} used of ${fmt.bytes(total)} · ${fmt.bytes(st.disk.free_bytes)} free`,
              st.mount_required ? (st.mounted ? ` · mounted from ${st.mount_source}` : ' · NOT MOUNTED') : ' · mount check disabled'))),
        h('div', { class: 'grid g2 mt' },
          h('div', { class: 'card' }, h('div', { class: 'row mb' }, h('h2', { style: { margin: 0 } }, 'Active imports & jobs'), h('div', { class: 'sp' }), h('a', { href: '#/jobs' }, 'Job Center')),
            o.active_jobs.length ? h('table', { class: 'tbl' }, h('tbody', null, o.active_jobs.map(j => h('tr', { class: 'click', onclick: () => go('/jobs/' + j.id) },
              h('td', null, badge(j.status)), h('td', null, `#${j.id} `, j.title || j.type, h('div', { class: 'tiny muted' }, jobProgressText({ ...j, percent: null }))),
              h('td', { style: { width: '120px' } }, progressBar({ ...j, percent: j.progress?.total_bytes ? Math.round(100 * (j.progress.bytes || 0) / j.progress.total_bytes) : null })))))) : h('div', { class: 'muted' }, 'Nothing running.')),
          h('div', { class: 'card' }, h('h2', null, 'Failed jobs (7 days)'),
            o.failed_jobs.length ? h('table', { class: 'tbl' }, h('tbody', null, o.failed_jobs.map(j => h('tr', { class: 'click', onclick: () => go('/jobs/' + j.id) },
              h('td', null, `#${j.id} ${j.title || j.type}`, h('div', { class: 'tiny', style: { color: 'var(--red-700)' } }, (j.error || '').slice(0, 160))), h('td', { class: 'nowrap muted' }, fmt.ago(j.finished_at)))))) : h('div', { class: 'muted' }, 'No failures.'))),
        h('div', { class: 'card mt' }, h('h2', null, 'Recent exports'),
          o.recent_exports.length ? h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['Database', 'Format', 'Scope', 'Status', 'Rows', 'Size', 'Created', ''].map(x => h('th', null, x)))),
            h('tbody', null, o.recent_exports.map(e => h('tr', null, h('td', null, h('a', { href: `#/db/${e.database_id}/exports` }, e.database_name)), h('td', null, e.format.toUpperCase()), h('td', null, e.scope),
              h('td', null, badge(e.status)), h('td', { class: 'num' }, fmt.n(e.row_count)), h('td', { class: 'num' }, fmt.bytes(e.size_bytes)), h('td', null, fmt.ago(e.created_at)),
              h('td', null, e.status === 'succeeded' ? h('a', { href: `${BASE}/ui-api/exports/${e.id}/download` }, 'Download') : null))))) : h('div', { class: 'muted' }, 'No exports yet.')),
        h('div', { class: 'small muted mt' }, 'Workers: ', o.services.workers.length ? o.services.workers.map(w => `${w.lease_owner} (${w.jobs} job(s), heartbeat ${fmt.ago(w.last_heartbeat)})`).join(', ') : 'idle or not running'));
    } catch (e) { mount(body, errBox(e)); }
    timer = setTimeout(load, 5000);
  };
  const body = h('div');
  mount(page, pageHead('Overview', 'Catalog, storage and background work at a glance'), lookupBox, body);
  load();
  return () => clearTimeout(timer);
});
const stat = (l, v, extra) => h('div', { class: 'card stat' }, h('div', { class: 'l' }, l), h('div', { class: 'v' }, v), extra ? h('div', { class: 'small' }, extra) : null);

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
      mount(body, r.items.length ? h('div', { class: 'tblwrap' }, h('table', { class: 'tbl' },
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
  const value = h('input', { placeholder: '+919876543210', value: params.value || '', style: { width: '280px' } });
  const scopeSel = sel([['all', 'All enabled databases']], 'all');
  const country = sel([['', 'Default country'], 'IN', 'US', 'GB', 'AE', 'SA', 'SG', 'AU', 'DE', 'FR', 'PK', 'BD', 'NP', 'LK', 'ID', 'BR', 'ZA', 'NG', 'CA'], '');
  const out = h('div');
  const typeSeg = h('div', { class: 'seg' });
  const renderSeg = () => mount(typeSeg, ['mobile', 'email'].map(t => h('button', { class: t === type ? 'on' : '', type: 'button', onclick: () => { type = t; value.placeholder = t === 'mobile' ? '+919876543210' : 'orders@example.com'; renderSeg(); } }, t === 'mobile' ? 'Mobile' : 'Email')));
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
  const renderResults = r => {
    if (!results.length) { mount(out, h('div', { class: 'card empty' }, `No records found for ${r.normalized_masked} (${r.type}) in ${r.scope === 'all' ? 'enabled databases' : r.database_id}.`)); return; }
    const groups = {};
    results.forEach(x => { const k = x.database_id + '|' + x.table; (groups[k] ??= { db: x.database_name, dbid: x.database_id, table: x.table, rows: [] }).rows.push(x); });
    mount(out, h('div', { class: 'row mb muted' }, `${results.length}${cursor ? '+' : ''} record(s) for `, h('b', null, r.normalized_masked), ` · ${r.took_ms} ms · grouped by database and table`),
      Object.values(groups).map(g => h('div', { class: 'card resgroup' }, h('div', { class: 'rgh' }, h('a', { href: `#/db/${g.dbid}` }, g.db), h('span', { class: 'muted' }, '›'), g.table, h('span', { class: 'badge' }, g.rows.length)),
        h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['Record ID', 'Matched fields', 'Identifier', ''].map(x => h('th', null, x)))),
          h('tbody', null, g.rows.map(x => h('tr', { class: 'click', onclick: () => recordDrawer(x.database_id, x.table_id, x.record_id, x.matched_fields) },
            h('td', { class: 'mono' }, x.record_id), h('td', null, x.matched_fields.map(f => h('span', { class: 'tag' }, f))), h('td', { class: 'mono' }, x.masked_value), h('td', null, h('a', { href: '#' , onclick: e => e.preventDefault() }, 'Details')))))))),
      cursor ? h('button', { onclick: () => run(true) }, 'Load more') : null);
  };
  const form = h('form', { class: 'card row', onsubmit: e => { e.preventDefault(); run(false); } }, typeSeg, value, scopeSel, country, h('button', { class: 'primary', type: 'submit' }, 'Search'));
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
        h('div', { class: 'tblwrap' }, h('table', { class: 'tbl' },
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
      mount(keysEl, r.keys.length ? h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['Name', 'Key', 'Databases', 'Rate limit', 'Requests 24h', 'Last used', 'Status', ''].map(x => h('th', null, x)))),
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
        h('div', { class: 'tblwrap', style: { maxHeight: '360px' } }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['Time', 'Caller', 'Request', 'Type', 'Scope', 'Database', 'Status', 'Results', 'ms'].map(x => h('th', null, x)))),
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
    tDb = sel([['', '—']], ''), tLimit = h('input', { type: 'number', value: 25, style: { width: '70px' } }), tCursor = h('input', { placeholder: 'cursor (optional)' });
  const tEndpoint = sel([['POST /api/v1/search', 'POST /api/v1/search'], ['GET /api/v1/databases', 'GET /api/v1/databases']], 'POST /api/v1/search');
  const resEl = h('div'), curlEl = h('pre', { class: 'code' });
  const body = () => { const b = { type: tType.value, value: tValue.value, scope: tScope.value, limit: +tLimit.value }; if (tScope.value === 'database') b.database_id = tDb.value; if (tCursor.value) b.cursor = tCursor.value; return b; };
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
  mount(tester, h('div', { class: 'form' }, field('API key', testerKey), h('div', { class: 'row' }, tEndpoint), h('div', { class: 'row' }, tType, tValue, tScope, tDb, field('limit', tLimit), tCursor),
    h('div', { class: 'row' }, h('button', { class: 'primary', onclick: () => send().catch(fail) }, 'Send request'))), h('h3', { class: 'mt' }, 'cURL'), curlEl, h('h3', { class: 'mt' }, 'Response'), resEl);
  GET('/ui-api/databases?per_page=200').then(r => { dbs = r.items; mount(tDb, r.items.map(d => h('option', { value: d.id }, d.id))); updCurl(); }).catch(fail);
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
  "country": "IN"                       // optional, for local-format numbers
}
200 → {"type","normalized_masked","scope","database_id",
       "results":[{"database_id","database_name","table",
                   "record_id","matched_fields":[..],"masked_value"}],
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
      mount(page, pageHead('Settings', 'Storage, search defaults, worker limits, users and roles'),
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
        h('div', { class: 'card mt' }, h('div', { class: 'row mb' }, h('h2', { style: { margin: 0 } }, 'Users and roles'), h('div', { class: 'sp' }), h('button', { onclick: () => userForm(null, dbr.items) }, '+ Add user')),
          h('div', { class: 'small muted mb' }, 'Admins see every database and hidden columns. Analysts and viewers see only granted databases; viewers cannot import, edit or export.'),
          h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['User', 'Role', 'Databases', 'Last login', 'Status', ''].map(x => h('th', null, x)))),
            h('tbody', null, us.users.map(u => h('tr', null, h('td', null, u.username, h('div', { class: 'tiny muted' }, u.display_name)), h('td', null, u.role),
              h('td', null, u.role === 'admin' ? h('span', { class: 'muted' }, 'all') : u.databases.map(d => h('span', { class: 'tag' }, d.database_id + (d.can_export ? '' : ' (no export)')))),
              h('td', null, fmt.ago(u.last_login_at)), h('td', null, u.is_active ? h('span', { class: 'badge ok' }, 'active') : h('span', { class: 'badge' }, 'disabled')),
              h('td', null, h('button', { class: 'sm', onclick: () => userForm(u, dbr.items) }, 'Edit'))))))));
    } catch (e) { mount(page, errBox(e)); }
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
