/* Import wizard: source -> target -> preview & map -> search fields -> start -> validate & publish. */
(() => {
'use strict';
const { h, sel, field, mount, clear, GET, POST, qs, fmt, badge, toast, fail, errBox, drawer, route, go, pageHead, progressBar, jobProgressText, S } = window.DC;
const TYPES = ['String', 'Int64', 'Float64', 'Decimal', 'Date', 'DateTime', 'Bool', 'JSON'];
const STEPS = ['Source', 'Target', 'Preview & map', 'Search fields', 'Start', 'Validate & publish'];
const COUNTRIES = ['IN', 'US', 'CA', 'GB', 'AE', 'SA', 'SG', 'AU', 'DE', 'FR', 'PK', 'BD', 'NP', 'LK', 'ID', 'BR', 'ZA', 'NG'];

const safeCol = (name, used) => {
  let b = String(name).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'column';
  if (/^[0-9]/.test(b)) b = 'c_' + b;
  b = b.slice(0, 55);
  let c = b, n = 2;
  while (used.has(c)) c = `${b}_${n++}`;
  used.add(c);
  return c;
};

route(/^\/imports$/, (page, _m, params) => {
  if (S.me.role === 'viewer') { mount(page, h('div', { class: 'alert warn' }, 'Your role (viewer) cannot import data.')); return; }
  const W = { step: 0, mode: params.connection_id ? 'connection' : 'files', files: [], connectionId: params.connection_id ? +params.connection_id : null, refs: [],
    target: { mode: params.refresh ? 'refresh' : 'create', database_id: params.refresh || '', name: '', description: '', tags: '', phone_country: '' },
    tables: [], autoPublish: true, keepOther: true, jobId: null, browsePath: params.path || null };
  const stepsEl = h('div', { class: 'steps' }), body = h('div'), nav = h('div', { class: 'row mt' });
  let timer;
  const render = () => {
    mount(stepsEl, STEPS.map((s, i) => h('div', { class: i === W.step ? 'on' : i < W.step ? 'done' : '' }, h('b', null, i < W.step ? '✓' : i + 1), s)));
    clear(nav);
    [stepSource, stepTarget, stepMap, stepSearch, stepStart, stepProgress][W.step](body);
  };
  const next = () => { W.step++; render(); window.scrollTo(0, 0); };
  const back = () => { W.step--; render(); };
  const navBtns = (canNext, label = 'Next', onNext = next) => mount(nav, W.step > 0 && W.step < 5 ? h('button', { onclick: back }, '‹ Back') : null, h('div', { class: 'sp' }),
    W.step < 5 ? h('button', { class: 'primary', disabled: !canNext, onclick: onNext }, label) : null);

  // -------------------------------------------------------------------------------------
  // 1. Source
  // -------------------------------------------------------------------------------------
  function stepSource(el) {
    const tabs = h('div', { class: 'seg mb' });
    const pane = h('div');
    const renderTabs = () => mount(tabs, [['files', 'Files & folders'], ['archive', 'Archives'], ['connection', 'Database connection'], ['dump', 'SQL dump / backup']].map(([k, l]) =>
      h('button', { class: W.mode === k ? 'on' : '', onclick: () => { W.mode = k; renderTabs(); paneFor(); } }, l)));
    const paneFor = () => ({ files: paneFiles, archive: paneArchive, connection: paneConnection, dump: paneDump })[W.mode](pane);
    renderTabs(); paneFor();
    mount(el, h('div', { class: 'card' }, tabs, pane));
  }

  function browser(onSelect, opts = {}) {
    const box = h('div');
    let cur = null, entries = [], selected = new Set(W.files);
    const load = async path => {
      try {
        const r = await GET('/ui-api/fs/browse' + qs({ path }));
        cur = r; entries = r.entries;
        draw();
      } catch (e) { mount(box, errBox(e)); }
    };
    const draw = () => {
      const files = entries.filter(e => !e.is_dir);
      mount(box, h('div', { class: 'row mb' }, cur.roots.map(r => h('button', { class: 'sm', onclick: () => load(r.path) }, r.label)),
          h('span', { class: 'mono small' }, cur.path), h('div', { class: 'sp' }),
          h('button', { class: 'sm', onclick: () => { files.forEach(f => (!opts.filter || opts.filter(f)) && selected.add(f.path)); draw(); onSelect([...selected]); } }, 'Select all files here'),
          h('button', { class: 'sm', onclick: () => { selected.clear(); draw(); onSelect([]); } }, 'Clear')),
        h('div', { class: 'fileList' },
          cur.parent ? h('div', { class: 'fi', style: { cursor: 'pointer' }, onclick: () => load(cur.parent) }, '📁 ..') : null,
          entries.map(e => e.is_dir ? h('div', { class: 'fi', style: { cursor: 'pointer' }, onclick: () => load(e.path) }, '📁 ', e.name) :
            h('label', { class: 'fi' }, h('input', { type: 'checkbox', checked: selected.has(e.path), disabled: opts.filter && !opts.filter(e), onchange: ev => { ev.target.checked ? selected.add(e.path) : selected.delete(e.path); onSelect([...selected]); } }),
              h('span', { style: { flex: 1 } }, e.name), h('span', { class: 'muted small' }, fmt.bytes(e.size_bytes)))),
          !entries.length ? h('div', { class: 'empty' }, 'Empty folder. Copy source files to the incoming directory on the HDD.') : null),
        h('div', { class: 'small muted mt' }, `${selected.size} file(s) selected`, cur.truncated ? ' · listing truncated at 5000 entries' : ''));
    };
    load(W.browsePath || undefined);
    return box;
  }

  function paneFiles(el) {
    mount(el, h('div', { class: 'small muted mb' }, 'Select CSV/TSV, JSON/JSONL or Parquet files (for example 50+ split CSVs) from the HDD import directories. Large files are never uploaded through the browser.'),
      browser(paths => { W.files = paths; navBtns(W.files.length > 0); }, { filter: e => /\.(csv|tsv|txt|psv|json|jsonl|ndjson|parquet)$/i.test(e.name) }));
    navBtns(W.files.length > 0);
  }

  function paneArchive(el) {
    let picked = [];
    const out = h('div');
    mount(el, h('div', { class: 'small muted mb' }, 'Select an archive or every part of a split archive (backup.zip.001…, backup.z01…backup.zip, backup_001.zip…). Missing parts are detected; extraction runs as a background job into the job’s staging directory.'),
      browser(p => { picked = p; }, {}), h('div', { class: 'row mt' }, h('button', { onclick: async () => {
        try {
          const r = await POST('/ui-api/imports/inspect-archives', { paths: picked });
          mount(out, r.sets.map(s => h('div', { class: 'group' }, h('div', { class: 'gh' }, h('b', null, s.base), h('span', { class: 'badge' }, s.kind), s.ok ? h('span', { class: 'badge ok' }, `${s.parts.length} part(s) complete`) : h('span', { class: 'badge err' }, 'incomplete'), h('div', { class: 'sp' }),
            h('button', { class: 'primary sm', disabled: !s.ok, onclick: () => POST('/ui-api/imports/extract', { set: s }).then(x => { toast(`Extraction queued (job #${x.job_id})`); trackExtract(x); }).catch(fail) }, 'Extract to staging')),
            h('div', { class: 'gb small' }, s.note || '', s.missing.length ? h('div', { style: { color: 'var(--red-700)' } }, 'Missing: ' + s.missing.join(', ')) : null))),
            r.other.length ? h('div', { class: 'small muted' }, `${r.other.length} selected file(s) are not archives.`) : null);
        } catch (e) { mount(out, errBox(e)); }
      } }, 'Inspect selection')), out);
    const trackExtract = x => {
      const box = h('div', { class: 'alert info mt' }, `Extracting (job #${x.job_id})…`);
      out.appendChild(box);
      const poll = async () => {
        const r = await GET('/ui-api/jobs/' + x.job_id);
        const j = r.job;
        if (j.status === 'succeeded') { mount(box, 'Extracted ', fmt.n(j.result.files), ' file(s). ', h('button', { class: 'sm primary', onclick: () => { W.mode = 'files'; W.browsePath = j.result.dest; W.files = []; render(); } }, 'Select extracted files →')); return; }
        if (['failed', 'cancelled'].includes(j.status)) { mount(box, `Extraction ${j.status}: ${j.error || ''}`); box.className = 'alert err mt'; return; }
        mount(box, `Extracting (job #${x.job_id}) · ${jobProgressText(j)}`, progressBar(j));
        timer = setTimeout(poll, 1500);
      };
      poll();
    };
    navBtns(false);
  }

  function paneConnection(el) {
    const list = h('div'), srcEl = h('div');
    const load = async () => {
      const r = await GET('/ui-api/connections');
      mount(list, h('div', { class: 'row mb' }, sel([['', 'Choose a saved connection…'], ...r.connections.map(c => [c.id, `${c.name} (${c.type})`])], W.connectionId || '', { onchange: e => { W.connectionId = +e.target.value || null; W.refs = []; discover(); } }),
        h('button', { onclick: newConnection }, '+ New connection'), W.connectionId ? h('button', { onclick: () => POST(`/ui-api/connections/${W.connectionId}/test`).then(x => toast(`Connected: ${x.sources} table(s)/collection(s) visible`)).catch(fail) }, 'Test') : null));
      if (W.connectionId) discover();
    };
    const discover = async () => {
      mount(srcEl, h('div', { class: 'muted' }, 'Discovering…'));
      try {
        const r = await POST('/ui-api/imports/discover', { connection_id: W.connectionId });
        const filter = h('input', { placeholder: 'Filter…' });
        const rows = h('div', { class: 'fileList' });
        const draw = () => mount(rows, r.sources.filter(s => s.name.toLowerCase().includes(filter.value.toLowerCase())).map(s => h('label', { class: 'fi' },
          h('input', { type: 'checkbox', checked: W.refs.includes(s.ref), onchange: e => { W.refs = W.refs.filter(x => x !== s.ref); if (e.target.checked) W.refs.push(s.ref); navBtns(W.refs.length > 0); } }),
          h('span', { style: { flex: 1 } }, s.name), h('span', { class: 'muted small' }, s.kind), s.rows_estimate != null ? h('span', { class: 'muted small' }, '~' + fmt.n(s.rows_estimate) + ' rows') : null)));
        filter.addEventListener('input', draw);
        mount(srcEl, h('div', { class: 'row mb' }, filter, h('span', { class: 'small muted' }, `${r.sources.length} table(s)/collection(s)`)), rows);
        draw();
      } catch (e) { mount(srcEl, errBox(e)); }
      navBtns(W.refs.length > 0);
    };
    const newConnection = () => {
      const type = sel([['mysql', 'MySQL / MariaDB'], ['mongodb', 'MongoDB'], ['postgresql', 'PostgreSQL'], ['sqlserver', 'SQL Server'], ['clickhouse', 'ClickHouse on this server (fast copy)']], 'mysql');
      const f = { name: h('input'), host: h('input', { value: '127.0.0.1' }), port: h('input', { placeholder: 'default' }), user: h('input'), password: h('input', { type: 'password' }), database: h('input', { placeholder: 'optional' }), socket: h('input', { placeholder: 'optional unix socket' }), uri: h('input', { placeholder: 'mongodb://user:pass@host:27017/?authSource=admin' }) };
      const fields = h('div', { class: 'form' });
      const draw = () => mount(fields, field('Name', f.name), type.value === 'clickhouse' ? [field('Database', f.database, 'e.g. hdd_import. Leave empty to list every database the portal may read.'),
          h('div', { class: 'alert info small' }, 'Tables already in this server\'s ClickHouse are copied inside ClickHouse, which handles hundreds of millions of rows in minutes. ',
            'The portal can only read databases listed in CH_IMPORT_DATABASES in its .env file (then re-run the installer).')] : type.value === 'mongodb' ? [field('Connection URI (stored encrypted)', f.uri), field('Database (optional)', f.database)] :
        [h('div', { class: 'row' }, field('Host', f.host), field('Port', f.port)), field('User (use a read-only account)', f.user), field('Password (stored encrypted)', f.password), field('Database', f.database), type.value === 'mysql' ? field('Socket', f.socket) : null]);
      type.onchange = draw; draw();
      const d = drawer('New connection', h('div', { class: 'form' }, field('Type', type), fields), [h('button', { class: 'primary', onclick: async () => {
        const b = { type: type.value }; Object.entries(f).forEach(([k, i]) => { if (i.value) b[k] = i.value; });
        try { const r = await POST('/ui-api/connections', b); W.connectionId = r.id; d.close(); load(); } catch (e) { fail(e); }
      } }, 'Save connection')]);
    };
    mount(el, h('div', { class: 'small muted mb' }, 'Read rows from a live database in bounded batches (keyset pagination on the primary key). The connection should use read-only credentials.'), list, srcEl);
    load().catch(e => mount(list, errBox(e)));
    navBtns(W.refs.length > 0);
  }

  function paneDump(el) {
    let picked = [];
    const out = h('div');
    mount(el, h('div', { class: 'small muted mb' }, 'Large SQL dumps and backups are restored server-side into an isolated staging instance on the HDD (Unix socket only), then imported table by table through the matching connector.'),
      browser(p => { picked = p; }, {}),
      h('div', { class: 'row mt' }, h('button', { onclick: async () => {
        if (picked.length !== 1) { toast('Select exactly one dump file', true); return; }
        try {
          const r = await POST('/ui-api/imports/detect-dump', { path: picked[0] });
          mount(out, h('div', { class: 'group mt' }, h('div', { class: 'gh' }, h('b', null, picked[0].split('/').pop()), h('span', { class: 'badge' }, r.engine || 'unknown'), h('span', { class: 'badge' }, r.format), r.compressed ? h('span', { class: 'badge' }, 'gzip') : null, h('div', { class: 'sp' }),
            r.restore_supported ? h('button', { class: 'primary sm', onclick: () => POST('/ui-api/imports/restore', { path: picked[0], engine: r.engine, format: r.format }).then(x => { toast(`Restore queued (job #${x.job_id})`); go('/jobs/' + x.job_id); }).catch(fail) }, 'Restore into staging') : null),
            h('div', { class: 'gb small' }, r.notes, r.size_bytes ? ` · ${fmt.bytes(r.size_bytes)}` : '')));
        } catch (e) { mount(out, errBox(e)); }
      } }, 'Identify format')), out);
    navBtns(false);
  }

  // -------------------------------------------------------------------------------------
  // 2. Target
  // -------------------------------------------------------------------------------------
  function stepTarget(el) {
    const t = W.target;
    const box = h('div', { class: 'form' });
    const seg = h('div', { class: 'seg' });
    const draw = async () => {
      mount(seg, [['create', 'Create a new catalog database'], ['refresh', 'Refresh an existing database']].map(([k, l]) => h('button', { class: t.mode === k ? 'on' : '', onclick: () => { t.mode = k; draw(); } }, l)));
      if (t.mode === 'create') {
        const name = h('input', { value: t.name, oninput: e => { t.name = e.target.value; navBtns(!!t.name); } });
        mount(box, field('Database name', name), field('Description', h('input', { value: t.description, oninput: e => { t.description = e.target.value; } })),
          field('Tags (comma separated)', h('input', { value: t.tags, oninput: e => { t.tags = e.target.value; } })),
          field('Default phone country for local numbers', sel([['', `Global default (${S.defaultCountry || 'IN'})`], ...COUNTRIES], t.phone_country, { onchange: e => { t.phone_country = e.target.value; } })));
        navBtns(!!t.name);
      } else {
        const r = await GET('/ui-api/databases?per_page=200');
        mount(box, field('Database', sel([['', 'Choose…'], ...r.items.map(d => [d.id, `${d.name} (${d.id})`])], t.database_id, { onchange: e => { t.database_id = e.target.value; navBtns(!!t.database_id); } })),
          h('label', { class: 'row' }, h('input', { type: 'checkbox', checked: W.keepOther, onchange: e => { W.keepOther = e.target.checked; } }), 'Keep published tables that are not part of this import (carried forward unchanged)'),
          h('div', { class: 'alert info' }, 'The refresh is staged as a new version. Dashboards, records, Global Search and the API keep using the current published version until the new data and its lookup index are validated and published together.'));
        navBtns(!!t.database_id);
      }
    };
    mount(el, h('div', { class: 'card' }, seg, h('div', { class: 'mt' }, box)));
    draw();
  }

  // -------------------------------------------------------------------------------------
  // 3. Preview & map
  // -------------------------------------------------------------------------------------
  function buildColumns(preview) {
    const used = new Set();
    return preview.columns.map(c => ({ source: c.source, name: c.source.replace(/\./g, ' › '), col: safeCol(c.source, used), type: c.type || 'String', format: c.format || null, include: true, hidden: false, search: c.search || '' }));
  }

  async function stepMap(el) {
    mount(el, h('div', { class: 'card muted' }, 'Reading previews…'));
    try {
      if (!W.tables.length) {
        if (W.mode === 'connection') {
          for (const ref of W.refs) {
            const p = await POST('/ui-api/imports/preview', { connection_id: W.connectionId, ref });
            const cols = buildColumns(p);
            if (p.nested) cols.push({ source: '__doc__', name: 'Document', col: 'document', type: 'JSON', include: true, hidden: false, search: '' });
            W.tables.push({ name: ref.split('.').pop().replace(/[_-]+/g, ' ').replace(/\b\w/g, m => m.toUpperCase()), kind: 'table', refs: [ref], preview: p, columns: cols, format: {}, maps: {} });
          }
        } else {
          const g = await POST('/ui-api/imports/groups', { paths: W.files });
          for (const grp of g.groups) {
            const p = await POST('/ui-api/imports/preview', { path: grp.files[0] });
            const cols = buildColumns(p);
            if (p.nested) cols.push({ source: '__doc__', name: 'Document', col: 'document', type: 'JSON', include: true, hidden: false, search: '' });
            W.tables.push({ name: grp.table_name, kind: grp.kind, files: grp.files, preview: p, columns: cols, format: p.format?.delimiter ? { ...p.format } : {}, maps: {}, validation: null });
          }
        }
      }
      renderMap(el);
    } catch (e) { mount(el, errBox(e)); navBtns(false); }
  }

  function renderMap(el) {
    const groupsEl = h('div');
    const draw = () => mount(groupsEl, W.tables.map((t, ti) => tableCard(t, ti, draw)));
    const allFiles = W.tables.flatMap(t => t.files || []);
    mount(el, W.mode !== 'connection' ? h('div', { class: 'card mb row' }, h('span', null, `${allFiles.length} file(s) grouped into ${W.tables.length} table(s). Files are grouped by name (customers_001…customers_050 → Customers); move files between tables if needed.`)) : null, groupsEl);
    draw();
    const ok = () => W.tables.length && W.tables.every(t => t.name && t.columns.some(c => c.include) && (W.mode === 'connection' || (t.validation && (t.validation.ok || t.validation.files.every(f => f.status === 'ok' || f.resolved)))));
    navBtns(true, 'Next', () => {
      if (!ok()) { toast('Validate every file group and resolve header mismatches first', true); return; }
      next();
    });
  }

  function tableCard(t, ti, redraw) {
    const g = h('div', { class: 'group' });
    const name = h('input', { value: t.name, style: { width: '220px', fontWeight: 600 }, oninput: e => { t.name = e.target.value; } });
    const fmtRow = t.kind === 'csv' ? h('div', { class: 'row mb' },
      field('Delimiter', sel([[',', 'comma ,'], [';', 'semicolon ;'], ['\t', 'tab'], ['|', 'pipe |']], t.format.delimiter, { onchange: e => { t.format.delimiter = e.target.value; refreshPreview(); } })),
      field('Encoding', sel(['utf-8', 'utf-8-sig', 'cp1252', 'latin-1', 'utf-16'], t.format.encoding, { onchange: e => { t.format.encoding = e.target.value; refreshPreview(); } })),
      field('Header row', sel([['1', 'first row is header'], ['0', 'no header']], t.format.has_header === false ? '0' : '1', { onchange: e => { t.format.has_header = e.target.value === '1'; refreshPreview(true); } })),
      field('Quote', sel([['"', 'double "'], ["'", "single '"]], t.format.quotechar || '"', { onchange: e => { t.format.quotechar = e.target.value; refreshPreview(); } }))) : null;
    const refreshPreview = async rebuild => {
      try {
        const p = await POST('/ui-api/imports/preview', { path: t.files[0], format: t.format });
        t.preview = p;
        if (rebuild || p.columns.length !== t.columns.length) t.columns = buildColumns(p);
        t.validation = null;
        redraw();
      } catch (e) { fail(e); }
    };
    const sample = c => (t.preview.rows || []).slice(0, 3).map(r => r[c.source]).filter(v => v != null && v !== '').map(v => typeof v === 'object' ? JSON.stringify(v) : String(v)).join(' | ');
    const colTable = h('table', { class: 'tbl maptbl' }, h('thead', null, h('tr', null, ['Include', 'Source', 'Name', 'Field id', 'Type', 'Format', 'Hidden', 'Sample values'].map(x => h('th', null, x)))),
      h('tbody', null, t.columns.map(c => h('tr', null,
        h('td', null, h('input', { type: 'checkbox', checked: c.include, onchange: e => { c.include = e.target.checked; } })),
        h('td', { class: 'mono small' }, c.source === '__doc__' ? '(full document)' : c.source),
        h('td', null, h('input', { value: c.name, oninput: e => { c.name = e.target.value; } })),
        h('td', null, h('input', { value: c.col, class: 'mono', style: { width: '140px' }, oninput: e => { c.col = e.target.value; } })),
        h('td', null, sel(TYPES, c.type, { onchange: e => { c.type = e.target.value; } })),
        h('td', null, ['Date', 'DateTime'].includes(c.type) ? h('input', { value: c.format || '', placeholder: 'auto', style: { width: '110px' }, title: 'strftime format, e.g. %d/%m/%Y', oninput: e => { c.format = e.target.value || null; } }) : null),
        h('td', null, h('input', { type: 'checkbox', checked: c.hidden, title: 'Hidden columns are only visible to admins', onchange: e => { c.hidden = e.target.checked; } })),
        h('td', { class: 'sample', title: sample(c) }, sample(c))))));
    const valEl = h('div');
    const validate = async () => {
      mount(valEl, h('span', { class: 'muted small' }, `Checking headers of ${t.files.length} file(s)…`));
      try {
        const r = await POST('/ui-api/imports/validate-group', { files: t.files, format: t.format, columns: t.columns.filter(c => c.source !== '__doc__').map(c => c.source) });
        t.validation = r;
        drawVal();
      } catch (e) { mount(valEl, errBox(e)); }
    };
    const drawVal = () => {
      const v = t.validation;
      if (!v) { mount(valEl, h('div', { class: 'alert warn small' }, `Not validated yet — every file in the group is checked before import.`)); return; }
      const bad = v.files.filter(f => f.status !== 'ok');
      mount(valEl, bad.length ? h('div', { class: 'alert warn' }, h('b', null, `${bad.length} of ${v.files.length} file(s) have different headers. `), 'Map each differing column explicitly or exclude the file:',
        bad.map(f => h('div', { class: 'card mt', style: { background: '#fff' } }, h('div', { class: 'row' }, h('b', { class: 'mono' }, f.name), f.resolved ? h('span', { class: 'badge ok' }, 'mapped') : h('span', { class: 'badge err' }, 'needs mapping'),
          h('div', { class: 'sp' }), h('button', { class: 'sm danger', onclick: () => { t.files = t.files.filter(x => x !== f.path); v.files = v.files.filter(x => x !== f); delete t.maps[f.path]; drawVal(); } }, 'Exclude file')),
          f.missing.length ? h('div', { class: 'small' }, 'Missing expected columns: ', f.missing.join(', '), ' (will be empty unless mapped below)') : null,
          f.extra.map(x => h('div', { class: 'row small' }, h('span', { class: 'mono' }, x), '→',
            sel([['', 'ignore this column'], ...t.columns.filter(c => c.source !== '__doc__').map(c => [c.source, c.source])], (t.maps[f.path] || {})[x] || (f.missing.length === 1 && f.extra.length === 1 ? f.missing[0] : ''),
              { onchange: e => { (t.maps[f.path] ||= {})[x] = e.target.value; if (!e.target.value) delete t.maps[f.path][x]; } }))),
          h('button', { class: 'sm mt', onclick: () => {
            const m = t.maps[f.path] ||= {};
            f.extra.forEach(x => { if (!(x in m) && f.missing.length === 1 && f.extra.length === 1) m[x] = f.missing[0]; });
            f.resolved = true; drawVal();
          } }, 'Confirm mapping for this file'))))
        : h('div', { class: 'alert ok small' }, `All ${v.files.length} file(s) have matching headers (${fmt.bytes(v.files.reduce((a, f) => a + f.size_bytes, 0))} total).`));
    };
    const filesEl = t.files ? h('details', null, h('summary', { class: 'small' }, `${t.files.length} file(s): ${t.files.slice(0, 3).map(f => f.split('/').pop()).join(', ')}${t.files.length > 3 ? ', …' : ''}`),
      h('div', { class: 'fileList', style: { maxHeight: '180px' } }, t.files.map(f => h('div', { class: 'fi' }, h('span', { class: 'mono small', style: { flex: 1 } }, f.split('/').pop()),
        W.tables.length > 1 ? sel([['', 'move to…'], ...W.tables.filter(x => x !== t).map(x => [x.name, x.name])], '', { onchange: e => { const dest = W.tables.find(x => x.name === e.target.value); if (!dest) return; t.files = t.files.filter(x => x !== f); dest.files.push(f); dest.validation = null; t.validation = null; if (!t.files.length) W.tables.splice(W.tables.indexOf(t), 1); redraw(); } }) : null)))) :
      h('div', { class: 'small mono' }, (t.refs || []).join(', '));
    mount(g, h('div', { class: 'gh' }, h('span', { class: 'muted' }, 'Table'), name, h('span', { class: 'badge' }, t.kind), t.preview.size_bytes ? h('span', { class: 'muted small' }, fmt.bytes(t.preview.size_bytes) + ' first file') : null,
        t.preview.rows_total ? h('span', { class: 'muted small' }, fmt.n(t.preview.rows_total) + ' rows') : null, h('div', { class: 'sp' }),
        t.files ? h('button', { class: 'sm', onclick: validate }, 'Validate all files') : null,
        h('button', { class: 'sm danger', onclick: () => { W.tables.splice(ti, 1); redraw(); } }, 'Remove')),
      h('div', { class: 'gb' }, filesEl, fmtRow, (t.preview.rejects || []).length ? h('div', { class: 'alert warn small' }, `${t.preview.rejects.length} malformed row(s) in the preview sample (e.g. line ${t.preview.rejects[0].ref}: ${t.preview.rejects[0].reason}). They will be rejected with reasons.`) : null,
        t.preview.nested ? h('div', { class: 'small muted mb' }, 'Nested documents: each leaf path (e.g. contact.mobile) can be exposed as a column for analytics and search; the full document is preserved in the Document column.') : null,
        h('div', { class: 'tblwrap', style: { maxHeight: '420px' } }, colTable), t.files ? h('div', { class: 'mt' }, valEl) : null));
    if (t.files) drawVal();
    return g;
  }

  // -------------------------------------------------------------------------------------
  // 4. Search fields
  // -------------------------------------------------------------------------------------
  function stepSearch(el) {
    mount(el, h('div', { class: 'alert info' }, 'Choose which fields map to Mobile or Email for Global Search and the API. Mobile numbers in local format are normalized with the selected country (or the database default); originals are preserved.'),
      W.tables.map(t => h('div', { class: 'card' }, h('h2', null, t.name), h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['Column', 'Type', 'Sample', 'Lookup as', 'Phone country'].map(x => h('th', null, x)))),
        h('tbody', null, t.columns.filter(c => c.include && c.source !== '__doc__').map(c => h('tr', null, h('td', null, c.name), h('td', { class: 'small' }, c.type),
          h('td', { class: 'sample' }, (t.preview.rows || []).slice(0, 2).map(r => r[c.source]).filter(Boolean).join(' | ')),
          h('td', null, sel([['', '—'], ['mobile', 'Mobile'], ['email', 'Email']], c.search, { onchange: e => { c.search = e.target.value; } })),
          h('td', null, sel([['', 'database default'], ...COUNTRIES], c.country || '', { onchange: e => { c.country = e.target.value; } })))))))));
    navBtns(true);
  }

  // -------------------------------------------------------------------------------------
  // 5. Start
  // -------------------------------------------------------------------------------------
  function payload() {
    return {
      target: { mode: W.target.mode, database_id: W.target.database_id || undefined, name: W.target.name, description: W.target.description, tags: W.target.tags.split(',').map(s => s.trim()).filter(Boolean), phone_country: W.target.phone_country || null },
      connection_id: W.mode === 'connection' ? W.connectionId : undefined,
      auto_publish: W.autoPublish,
      keep_other: W.keepOther,
      tables: W.tables.map(t => ({
        name: t.name, kind: t.kind, format: t.format, source_ref: (t.refs || []).join(','),
        columns: t.columns.filter(c => c.include).map(c => ({ source: c.source, name: c.name, col: c.col, type: c.type, format: c.format || undefined, hidden: c.hidden })),
        inputs: t.files ? t.files.map(f => ({ path: f, column_map: t.maps[f] || {} })) : t.refs.map(r => ({ ref: r })),
        search: t.columns.filter(c => c.include && c.search).map(c => ({ col: c.col, id_type: c.search, country: c.search === 'mobile' ? c.country || null : null })),
      })),
    };
  }
  function stepStart(el) {
    const p = payload();
    const files = p.tables.reduce((a, t) => a + t.inputs.length, 0);
    mount(el, h('div', { class: 'card' }, h('h2', null, 'Review'),
      h('div', { class: 'kv mb' }, h('div', null, 'Target'), h('div', null, p.target.mode === 'create' ? `New database “${p.target.name}”` : `Refresh ${p.target.database_id}` + (W.keepOther ? ' (other tables carried forward)' : '')),
        h('div', null, 'Source'), h('div', null, W.mode === 'connection' ? `Connection #${W.connectionId}` : `${files} file(s)`),
        h('div', null, 'Tables'), h('div', null, p.tables.map(t => h('div', null, `${t.name}: ${t.inputs.length} input(s), ${t.columns.length} column(s)`, t.search.length ? `, search: ${t.search.map(s => s.col + '→' + s.id_type).join(', ')}` : ''))),
        h('div', null, 'Chunking'), h('div', null, 'Rows are committed in idempotent chunks with checkpoints; an interrupted import resumes without duplicating committed rows.')),
      h('label', { class: 'row' }, h('input', { type: 'checkbox', checked: W.autoPublish, onchange: e => { W.autoPublish = e.target.checked; } }), 'Publish automatically after validation (otherwise publish from Import History)')));
    navBtns(true, 'Start import', async () => {
      try {
        const r = await POST('/ui-api/imports/start', payload());
        W.jobId = r.job_id; W.databaseId = r.database_id;
        toast(`Import job #${r.job_id} created`);
        next();
      } catch (e) { mount(nav, errBox(e), h('div', { class: 'sp' }), h('button', { onclick: back }, '‹ Back')); }
    });
  }

  // -------------------------------------------------------------------------------------
  // 6. Progress (validate & publish)
  // -------------------------------------------------------------------------------------
  function stepProgress(el) {
    const box = h('div', { class: 'card' });
    mount(el, box);
    const poll = async () => {
      try {
        const r = await GET(`/ui-api/jobs/${W.jobId}`);
        const j = r.job;
        const phase = j.checkpoint?.phase;
        mount(box, h('div', { class: 'row mb' }, h('h2', { style: { margin: 0 } }, `Job #${j.id}`), badge(j.status), h('div', { class: 'sp' }), h('a', { href: '#/jobs/' + j.id }, 'Open in Job Center')),
          progressBar(j), h('div', { class: 'small muted mb' }, jobProgressText(j)),
          h('div', { class: 'kv' }, h('div', null, 'Ingest'), h('div', null, ['validate', 'validated', 'published'].includes(phase) ? '✓ done' : j.status === 'queued' ? 'waiting for a worker' : 'in progress'),
            h('div', null, 'Validate'), h('div', null, ['validated', 'published'].includes(phase) ? '✓ row counts and index verified' : phase === 'validate' ? 'in progress' : '—'),
            h('div', null, 'Publish'), h('div', null, phase === 'published' ? '✓ published (UI and API switched atomically)' : W.autoPublish ? 'after validation' : 'manual (Import History)')),
          j.error ? h('div', { class: 'alert err mt' }, j.error) : null,
          j.status === 'succeeded' ? h('div', { class: 'alert ok mt' }, `Imported ${fmt.n(j.result.rows)} rows (${fmt.n(j.result.rejected)} rejected). `, h('a', { href: `#/db/${W.databaseId}` }, 'Open database →')) : null,
          h('div', { class: 'small muted mt' }, 'You can leave this page or close the browser; the import continues in the background.'));
        if (['queued', 'running', 'cancelling'].includes(j.status)) timer = setTimeout(poll, 1500);
      } catch (e) { mount(box, errBox(e)); }
    };
    poll();
  }

  mount(page, pageHead('Import', 'Step-by-step import from files, archives, live databases or dumps'), stepsEl, body, nav);
  render();
  return () => clearTimeout(timer);
});
})();
