/* Database workspace: Dashboards, Records, Schema, Data Quality, Exports, Import History, Search Settings. */
(() => {
'use strict';
const { h, sel, field, mount, clear, api, GET, POST, PUT, PATCH, DEL, qs, fmt, badge, kindBadge, toast, fail, errBox, drawer, barChart, lineChart, route, go, pageHead, progressBar, jobProgressText, S, BASE } = window.DC;

const TABS = [['dashboards', 'Dashboards'], ['records', 'Records'], ['schema', 'Schema'], ['quality', 'Data Quality'], ['exports', 'Exports'], ['history', 'Import History'], ['search', 'Search Settings']];
const OPS = {
  String: [['contains', 'contains'], ['eq', '='], ['neq', '≠'], ['starts', 'starts with'], ['not_contains', 'does not contain'], ['in', 'in (comma list)'], ['blank', 'is blank'], ['not_blank', 'is not blank']],
  num: [['eq', '='], ['neq', '≠'], ['gt', '>'], ['gte', '≥'], ['lt', '<'], ['lte', '≤'], ['between', 'between'], ['blank', 'is blank'], ['not_blank', 'is not blank']],
  date: [['between', 'between'], ['eq', '='], ['gte', 'on/after'], ['lte', 'on/before'], ['blank', 'is blank'], ['not_blank', 'is not blank']],
};
const opsFor = t => ['Int64', 'Float64', 'Decimal'].includes(t) ? OPS.num : ['Date', 'DateTime'].includes(t) ? OPS.date : OPS.String;

// pending drill-down filters handed from a dashboard to the Records tab
let pendingRecords = null;

route(/^\/db\/([^/]+)(?:\/([a-z]+))?(?:\/(\d+))?$/, (page, [dbid, tab, tid]) => {
  tab = tab || 'dashboards';
  const ctx = { dbid, tab, tid: tid ? +tid : null, cleanups: [] };
  const content = h('div'), side = h('div', { class: 'side' });
  mount(page, h('div', { class: 'muted' }, 'Loading…'));
  (async () => {
    try {
      const info = await GET(`/ui-api/databases/${encodeURIComponent(dbid)}`);
      ctx.info = info;
      ctx.tables = info.tables;
      if (!ctx.tid && ctx.tables.length) ctx.tid = ctx.tables[0].id;
      const db = info.database;
      const v = info.version;
      const filt = h('input', { placeholder: 'Filter tables…' });
      const list = h('div');
      const renderList = () => mount(list, ctx.tables.filter(t => t.name.toLowerCase().includes(filt.value.toLowerCase())).map(t =>
        h('div', { class: 'ti' + (t.id === ctx.tid ? ' on' : ''), onclick: () => go(`/db/${dbid}/${tab === 'dashboards' || tab === 'quality' || tab === 'history' || tab === 'exports' ? 'records' : tab}/${t.id}`) },
          h('span', null, t.name), h('span', { class: 'tiny muted' }, fmt.n(t.row_count)))));
      filt.addEventListener('input', renderList);
      renderList();
      mount(side, h('div', { class: 'tiny muted mb' }, `${ctx.tables.length} table(s) / collection(s)`), filt, list);
      const tabs = h('div', { class: 'tabs' }, TABS.map(([k, l]) => h('a', { href: `#/db/${dbid}/${k}${ctx.tid && ['records', 'schema'].includes(k) ? '/' + ctx.tid : ''}`, class: k === tab ? 'on' : '' }, l)));
      mount(page,
        h('div', { class: 'crumbs' }, h('a', { href: '#/databases' }, 'Databases'), ' › ', db.name, ctx.tid && ['records', 'schema'].includes(tab) ? ' › ' + (ctx.tables.find(t => t.id === ctx.tid)?.name || '') : ''),
        pageHead(db.name, h('span', null, h('span', { class: 'mono' }, db.id), ' · ', db.source_type, ' · ', badge(db.status), ' · ',
          v ? `published v${v.version_no} (${fmt.date(v.published_at)})` : 'no published version', db.tags.map(t => h('span', { class: 'tag', style: { marginLeft: '4px' } }, t))),
          info.permissions.can_edit ? h('button', { onclick: () => go(`/imports?refresh=${db.id}`) }, 'Refresh data') : null,
          info.permissions.can_edit ? h('button', { onclick: () => editDb(db) }, 'Edit') : null),
        info.pending_versions.length ? h('div', { class: 'alert info' }, `Version ${info.pending_versions.map(p => 'v' + p.version_no + ' (' + p.status + ')').join(', ')} is being prepared. Dashboards, records and search keep using `, v ? `v${v.version_no}` : 'nothing', ' until it is published.') : null,
        h('div', { class: 'ws' }, side, h('div', null, tabs, content)));
      if (!v && tab !== 'history') { mount(content, h('div', { class: 'card empty' }, 'This database has no published version yet. ', h('a', { href: `#/db/${dbid}/history` }, 'See import history'), ' or ', h('a', { href: '#/jobs' }, 'Job Center'), '.')); return; }
      const fn = { dashboards: tabDashboards, records: tabRecords, schema: tabSchema, quality: tabQuality, exports: tabExports, history: tabHistory, search: tabSearch }[tab];
      fn ? fn(content, ctx) : mount(content, h('div', { class: 'empty' }, 'Unknown tab'));
    } catch (e) { mount(page, errBox(e)); }
  })();
  return () => ctx.cleanups.forEach(f => f());
});

function editDb(db) {
  const name = h('input', { value: db.name }), desc = h('textarea', { rows: 3 }, db.description || ''), tags = h('input', { value: db.tags.join(', ') });
  const country = h('input', { value: db.phone_country || '', placeholder: 'e.g. IN (empty = global default)', style: { width: '120px' } });
  const search = h('input', { type: 'checkbox', checked: db.search_enabled }), archived = h('input', { type: 'checkbox', checked: db.status === 'archived' });
  const d = drawer('Edit database', h('div', { class: 'form' }, field('Name', name), field('Description', desc), field('Tags (comma separated)', tags), field('Phone country for local numbers', country),
    h('label', { class: 'row' }, search, 'Enabled for Global Search and API'), h('label', { class: 'row' }, archived, 'Archived (hidden from catalog and search)'),
    S.me.role === 'admin' ? h('div', { class: 'dangerzone' }, h('h3', null, 'Delete this database'),
      h('p', { class: 'small muted' }, 'Removes its tables, records, search entries, dashboards and exports. Your original source files are not touched. This cannot be undone.'),
      h('button', { class: 'danger', type: 'button', onclick: () => { d.close(); deleteDb(db); } }, 'Delete database…')) : null),
    [h('button', { class: 'primary', onclick: () => PATCH(`/ui-api/databases/${db.id}`, { name: name.value, description: desc.value, tags: tags.value.split(',').map(s => s.trim()).filter(Boolean), phone_country: country.value || null, search_enabled: search.checked, archived: archived.checked })
      .then(() => { d.close(); toast('Saved'); window.dispatchEvent(new HashChangeEvent('hashchange')); }).catch(fail) }, 'Save')]);
}

function deleteDb(db) {
  const inp = h('input', { placeholder: db.name, autocomplete: 'off', 'aria-label': 'Database name' });
  const btn = h('button', { class: 'danger solid', disabled: true, onclick: () => {
    btn.disabled = true;
    api('DELETE', `/ui-api/databases/${encodeURIComponent(db.id)}`, { confirm: inp.value.trim() })
      .then(r => { d.close(); toast(`Deleted ${db.name}. Its stored data is being removed in the background (job #${r.job_id}).`); go('/databases'); })
      .catch(e => { btn.disabled = false; fail(e); });
  } }, 'Delete permanently');
  inp.addEventListener('input', () => { btn.disabled = inp.value.trim() !== db.name; });
  const d = drawer('Delete ' + db.name, h('div', { class: 'form' },
    h('div', { class: 'alert err' }, h('b', null, 'This permanently deletes the database. '), 'All its tables, records, search entries, dashboards, saved views and exports are removed. Source files in the incoming folder stay where they are.'),
    field(`Type ${db.name} to confirm`, inp)), [h('button', { onclick: () => d.close() }, 'Cancel'), btn]);
  inp.focus();
}

// =======================================================================================
// Dashboards
// =======================================================================================
async function tabDashboards(el, ctx) {
  const { dbid, info } = ctx;
  let dashboards = (await GET(`/ui-api/databases/${dbid}/dashboards`)).dashboards;
  let cur = dashboards[0] || null, editing = false, filterVals = [];
  const tablesById = Object.fromEntries(ctx.tables.map(t => [t.id, t]));
  const allCols = [];
  ctx.tables.forEach(t => t.columns.forEach(c => allCols.push({ ...c, table_id: t.id, table: t.name })));
  const head = h('div', { class: 'row mb' }), filterBar = h('div', { class: 'filters' }), grid = h('div', { class: 'dgrid' });

  const renderHead = () => mount(head,
    sel(dashboards.map(d => [d.id, d.name + (d.is_summary ? ' (summary)' : '')]), cur?.id, { onchange: e => { cur = dashboards.find(d => d.id == e.target.value); filterVals = (cur.filters || []).map(f => ({ ...f })); render(); } }),
    h('div', { class: 'sp' }),
    editing ? [h('button', { onclick: () => addWidget() }, '+ Widget'), h('button', { onclick: () => relationshipsDrawer(ctx) }, 'Relationships'), h('button', { class: 'primary', onclick: save }, 'Save layout'), h('button', { onclick: () => { editing = false; reload(); } }, 'Discard')]
      : [info.permissions.can_export && cur ? h('button', { onclick: () => POST(`/ui-api/databases/${dbid}/exports`, { format: 'pdf', dashboard_id: cur.id, filters: activeFilters() }).then(r => toast(`PDF export queued (job #${r.job_id})`)).catch(fail) }, 'Export PDF') : null,
        cur ? h('button', { onclick: () => render(true) }, 'Refresh') : null,
        info.permissions.can_edit ? h('button', { onclick: newDashboard }, '+ Dashboard') : null,
        info.permissions.can_edit && cur ? h('button', { onclick: () => { editing = true; render(); } }, 'Edit') : null,
        info.permissions.can_edit && cur && !cur.is_summary ? h('button', { class: 'danger', onclick: () => confirm('Delete dashboard?') && DEL(`/ui-api/databases/${dbid}/dashboards/${cur.id}`).then(reload).catch(fail) }, 'Delete') : null]);

  const activeFilters = () => filterVals.filter(f => f.col && (['blank', 'not_blank'].includes(f.op) || (f.value ?? '') !== '' || (f.value2 ?? '') !== '')).map(f => ({ col: f.col, op: f.op, value: f.value, value2: f.value2, table_id: f.table_id ?? null }));

  const renderFilters = () => {
    clear(filterBar);
    filterBar.appendChild(h('span', { class: 'small muted' }, 'Filters'));
    filterVals.forEach((f, i) => {
      const col = allCols.find(c => c.col === f.col && (f.table_id == null || c.table_id === f.table_id));
      const type = col?.type || 'String';
      const val = h('input', { value: f.value ?? '', type: type === 'Date' ? 'date' : 'text', style: { width: type === 'Date' ? '130px' : '110px' }, placeholder: 'value' });
      const val2 = h('input', { value: f.value2 ?? '', type: type === 'Date' ? 'date' : 'text', style: { width: type === 'Date' ? '130px' : '90px', display: f.op === 'between' ? '' : 'none' }, placeholder: 'to' });
      const op = sel(opsFor(type), f.op, { onchange: e => { f.op = e.target.value; val2.style.display = f.op === 'between' ? '' : 'none'; val.style.display = ['blank', 'not_blank'].includes(f.op) ? 'none' : ''; } });
      val.style.display = ['blank', 'not_blank'].includes(f.op) ? 'none' : '';
      val.addEventListener('change', () => { f.value = val.value; });
      val2.addEventListener('change', () => { f.value2 = val2.value; });
      const colSel = sel([['', 'column…'], ...uniqueCols()], f.col ? f.col : '', { onchange: e => { f.col = e.target.value; const c = allCols.find(x => x.col === f.col); f.op = opsFor(c?.type || 'String')[0][0]; renderFilters(); } });
      filterBar.appendChild(h('span', { class: 'fchip' }, colSel, op, val, val2, h('button', { class: 'link', title: 'Remove', onclick: () => { filterVals.splice(i, 1); renderFilters(); loadWidgets(); } }, '✕')));
    });
    filterBar.append(h('button', { class: 'sm', onclick: () => { filterVals.push({ col: '', op: 'contains' }); renderFilters(); } }, '+ Filter'),
      h('button', { class: 'sm primary', onclick: () => loadWidgets() }, 'Apply'),
      editing ? h('span', { class: 'tiny muted' }, '(filters are saved with the layout as defaults)') : '');
  };
  const uniqueCols = () => { const seen = new Set(); return allCols.filter(c => !seen.has(c.col) && seen.add(c.col)).map(c => [c.col, c.name + (ctx.tables.length > 1 ? ` (${c.type})` : '')]); };

  const render = (refresh) => {
    renderHead(); renderFilters();
    if (!cur) { mount(grid, h('div', { class: 'card empty', style: { gridColumn: '1 / -1' } }, 'No dashboards yet. The summary dashboard is created after the first publish.')); return; }
    grid.classList.toggle('edit', editing);
    loadWidgets(refresh);
  };

  const loadWidgets = (refresh) => {
    clear(grid);
    const rows = Math.max(6, ...cur.widgets.map(w => w.y + w.h));
    grid.style.gridTemplateRows = `repeat(${rows + (editing ? 3 : 0)}, 56px)`;
    cur.widgets.forEach(w => {
      const body = h('div', { class: 'wb' }, h('div', { class: 'muted small' }, 'Loading…'));
      const meta = h('div', { class: 'wm' });
      const card = h('div', { class: 'widget', style: { gridColumn: `${w.x + 1} / span ${w.w}`, gridRow: `${w.y + 1} / span ${w.h}` } },
        h('div', { class: 'wh' }, h('h3', { title: w.title }, w.title || '(untitled)'), editing ? [h('button', { class: 'link sm', onclick: e => { e.stopPropagation(); addWidget(w); } }, 'Edit'), h('button', { class: 'link sm', onclick: e => { e.stopPropagation(); cur.widgets = cur.widgets.filter(x => x !== w); loadWidgets(); } }, '✕')] : null),
        body, meta, editing ? h('div', { class: 'rz' }) : null);
      grid.appendChild(card);
      if (editing) dragify(card, w);
      // each widget loads independently (cached results come back first)
      POST(`/ui-api/databases/${dbid}/widget`, { widget: w, filters: activeFilters(), refresh: !!refresh }).then(r => {
        const res = r.result;
        const drill = p => drillDown(ctx, w, p, activeFilters());
        if (w.type === 'kpi') mount(body, h('div', { class: 'kpi' }, fmt.n(res.value)), h('div', { class: 'small muted' }, `${w.measure?.agg || 'count'}${w.measure?.col ? ' of ' + w.measure.col : ''} · ${tablesById[w.table_id]?.name || ''}`));
        else if (w.type === 'bar') mount(body, barChart(res.points, { onClick: drill }));
        else if (w.type === 'line') mount(body, lineChart(res.points, { onClick: drill }));
        else mount(body, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, res.columns.map(c => h('th', null, c.name)))),
          h('tbody', null, res.rows.map(row => h('tr', { class: 'click', onclick: () => window.DC.recordDrawer(dbid, w.table_id, row._rid) }, res.columns.map(c => h('td', null, fmt.cell(row[c.col]))))))));
        mount(meta, kindBadge(r.meta.kind), h('span', null, `v${r.meta.version_no}`), h('span', null, r.meta.cached ? 'cached ' + fmt.ago(r.meta.computed_at) : `${r.meta.ms} ms`),
          h('span', { title: 'Data version published at' }, 'data ' + fmt.ago(r.meta.published_at)));
      }).catch(e => mount(body, h('div', { class: 'alert err small' }, e.message)));
    });
  };

  function dragify(card, w) {
    const cell = () => { const r = grid.getBoundingClientRect(); return { cw: (r.width + 10) / 12, ch: 66, left: r.left, top: r.top }; };
    card.addEventListener('pointerdown', e => {
      if (e.target.closest('button')) return;
      const resize = e.target.classList.contains('rz');
      const start = { x: e.clientX, y: e.clientY, wx: w.x, wy: w.y, ww: w.w, wh: w.h };
      card.classList.add('dragging'); card.setPointerCapture(e.pointerId);
      const move = ev => {
        const c = cell(); const dx = Math.round((ev.clientX - start.x) / c.cw), dy = Math.round((ev.clientY - start.y) / c.ch);
        if (resize) { w.w = Math.max(2, Math.min(12 - w.x, start.ww + dx)); w.h = Math.max(2, Math.min(12, start.wh + dy)); }
        else { w.x = Math.max(0, Math.min(12 - w.w, start.wx + dx)); w.y = Math.max(0, start.wy + dy); }
        card.style.gridColumn = `${w.x + 1} / span ${w.w}`; card.style.gridRow = `${w.y + 1} / span ${w.h}`;
      };
      const up = () => { card.classList.remove('dragging'); card.removeEventListener('pointermove', move); card.removeEventListener('pointerup', up); const rows = Math.max(6, ...cur.widgets.map(x => x.y + x.h)); grid.style.gridTemplateRows = `repeat(${rows + 3}, 56px)`; };
      card.addEventListener('pointermove', move); card.addEventListener('pointerup', up);
    });
  }

  async function save() {
    try {
      cur.filters = filterVals.filter(f => f.col);
      const r = await PUT(`/ui-api/databases/${dbid}/dashboards/${cur.id}`, { name: cur.name, widgets: cur.widgets, filters: cur.filters });
      dashboards = r.dashboards; cur = dashboards.find(d => d.id === cur.id); editing = false; toast('Dashboard saved'); render();
    } catch (e) { fail(e); }
  }
  async function reload() {
    dashboards = (await GET(`/ui-api/databases/${dbid}/dashboards`)).dashboards;
    cur = dashboards.find(d => d.id === cur?.id) || dashboards[0] || null;
    filterVals = (cur?.filters || []).map(f => ({ ...f }));
    render();
  }
  function newDashboard() {
    const name = prompt('Dashboard name');
    if (!name) return;
    POST(`/ui-api/databases/${dbid}/dashboards`, { name, widgets: [], filters: [] }).then(r => { dashboards = r.dashboards; cur = dashboards.find(d => d.id === r.id); editing = true; filterVals = []; render(); }).catch(fail);
  }
  function addWidget(existing) {
    const w = existing ? { ...existing } : { id: Math.random().toString(36).slice(2, 9), type: 'bar', title: '', table_id: ctx.tid || ctx.tables[0]?.id, measure: { agg: 'count' }, x: 0, y: Math.max(0, ...cur.widgets.map(x => x.y + x.h)), w: 6, h: 4, limit: 10 };
    widgetForm(ctx, w, nw => { if (existing) Object.assign(existing, nw); else cur.widgets.push(nw); loadWidgets(); });
  }
  filterVals = (cur?.filters || []).map(f => ({ ...f }));
  mount(el, head, filterBar, grid);
  render();
}

function widgetForm(ctx, w, onSave) {
  const rels = [];
  const body = h('div', { class: 'form' });
  const draw = () => {
    const t = ctx.tables.find(x => x.id == w.table_id) || ctx.tables[0];
    const cols = t.columns;
    const relSel = sel([['', 'No join'], ...rels.filter(r => r.left_table_id == t.id || r.right_table_id == t.id).map(r => [r.id, r.name])], w.relationship_id || '', { onchange: e => { w.relationship_id = e.target.value ? +e.target.value : null; draw(); } });
    let groupCols = cols.map(c => [c.col, `${c.name} (${c.type})`]);
    if (w.relationship_id) {
      const r = rels.find(x => x.id == w.relationship_id);
      const other = ctx.tables.find(x => x.id == (r.left_table_id == t.id ? r.right_table_id : r.left_table_id));
      if (other) groupCols = groupCols.concat(other.columns.map(c => ['r.' + c.col, `${other.name}.${c.name} (${c.type})`]));
    }
    const numCols = groupCols.filter(([, l]) => /(Int64|Float64|Decimal)\)$/.test(l));
    const title = h('input', { value: w.title || '', oninput: e => { w.title = e.target.value; } });
    mount(body,
      field('Type', sel([['kpi', 'KPI card'], ['bar', 'Bar chart'], ['line', 'Line chart'], ['table', 'Table']], w.type, { onchange: e => { w.type = e.target.value; draw(); } })),
      field('Title', title),
      field('Table', sel(ctx.tables.map(x => [x.id, x.name]), t.id, { onchange: e => { w.table_id = +e.target.value; w.group_by = ''; w.relationship_id = null; w.columns = []; draw(); } })),
      w.type !== 'table' ? field('Join (saved relationship, optional)', relSel) : null,
      w.type !== 'table' ? h('div', { class: 'row' },
        field('Measure', sel([['count', 'Count rows'], ['sum', 'Sum'], ['avg', 'Average'], ['min', 'Min'], ['max', 'Max'], ['uniq', 'Distinct (approx.)'], ['uniq_exact', 'Distinct (exact)']], w.measure?.agg || 'count', { onchange: e => { w.measure = { ...w.measure, agg: e.target.value }; draw(); } })),
        (w.measure?.agg || 'count') !== 'count' ? field('of column', sel([['', '—'], ...(['sum', 'avg'].includes(w.measure.agg) ? numCols : groupCols)], w.measure.col || '', { onchange: e => { w.measure.col = e.target.value; } })) : null) : null,
      ['bar', 'line'].includes(w.type) ? h('div', { class: 'row' },
        field('Group by', sel([['', '—'], ...groupCols], w.group_by || '', { onchange: e => { w.group_by = e.target.value; } })),
        w.type === 'line' ? field('Date bucket', sel(['day', 'week', 'month', 'year'], w.bucket || 'month', { onchange: e => { w.bucket = e.target.value; } })) : null,
        w.type === 'bar' ? field('Top N', h('input', { type: 'number', value: w.limit || 10, min: 1, max: 100, style: { width: '70px' }, oninput: e => { w.limit = +e.target.value; } })) : null) : null,
      w.type === 'table' ? field('Columns', h('div', { class: 'fileList', style: { padding: '6px', maxHeight: '180px' } }, cols.map(c => h('label', { class: 'row' },
        h('input', { type: 'checkbox', checked: (w.columns || []).includes(c.col), onchange: e => { w.columns = (w.columns || []).filter(x => x !== c.col); if (e.target.checked) w.columns.push(c.col); } }), c.name)))) : null,
      w.type === 'table' ? field('Rows', h('input', { type: 'number', value: w.limit || 10, min: 1, max: 200, style: { width: '80px' }, oninput: e => { w.limit = +e.target.value; } })) : null,
      field('Widget filters', widgetFilterEditor(w, cols)));
  };
  const d = drawer(w.title ? 'Edit widget' : 'Add widget', body, [h('button', { class: 'primary', onclick: () => { if (!w.title) w.title = autoTitle(ctx, w); onSave(w); d.close(); } }, 'Apply')]);
  GET(`/ui-api/databases/${ctx.dbid}/relationships`).then(r => { rels.push(...r.relationships); draw(); }).catch(() => draw());
}
const autoTitle = (ctx, w) => { const t = ctx.tables.find(x => x.id == w.table_id)?.name || ''; const m = w.measure?.agg && w.measure.agg !== 'count' ? `${w.measure.agg} ${w.measure.col}` : 'Rows'; return w.type === 'table' ? t : `${m}${w.group_by ? ' by ' + w.group_by : ''} · ${t}`; };

function widgetFilterEditor(w, cols) {
  w.filters = w.filters || [];
  const box = h('div');
  const draw = () => mount(box, w.filters.map((f, i) => {
    const c = cols.find(x => x.col === f.col);
    return h('div', { class: 'row', style: { marginBottom: '4px' } },
      sel([['', 'column…'], ...cols.map(c => [c.col, c.name])], f.col, { onchange: e => { f.col = e.target.value; f.op = opsFor(cols.find(x => x.col === f.col)?.type || 'String')[0][0]; draw(); } }),
      sel(opsFor(c?.type || 'String'), f.op, { onchange: e => { f.op = e.target.value; draw(); } }),
      !['blank', 'not_blank'].includes(f.op) ? h('input', { value: f.value || '', style: { width: '110px' }, oninput: e => { f.value = e.target.value; } }) : null,
      f.op === 'between' ? h('input', { value: f.value2 || '', style: { width: '110px' }, oninput: e => { f.value2 = e.target.value; } }) : null,
      h('button', { class: 'link', onclick: () => { w.filters.splice(i, 1); draw(); } }, '✕'));
  }), h('button', { class: 'sm', onclick: () => { w.filters.push({ col: '', op: 'eq' }); draw(); } }, '+ Filter'));
  draw();
  return box;
}

function drillDown(ctx, w, p, dashFilters) {
  const t = ctx.tables.find(x => x.id == w.table_id);
  if (!t || !w.group_by || String(w.group_by).startsWith('r.')) { toast('Drill-down is available for groupings on the widget table'); return; }
  const col = t.columns.find(c => c.col === w.group_by);
  const filters = [...dashFilters.filter(f => t.columns.some(c => c.col === f.col)), ...(w.filters || []).filter(f => f.col)];
  if (w.type === 'line' && col && ['Date', 'DateTime'].includes(col.type)) {
    const start = new Date(p.x + 'T00:00:00Z');
    const end = new Date(start);
    const b = w.bucket || 'month';
    if (b === 'day') end.setUTCDate(end.getUTCDate() + 0); else if (b === 'week') end.setUTCDate(end.getUTCDate() + 6); else if (b === 'year') { end.setUTCFullYear(end.getUTCFullYear() + 1); end.setUTCDate(end.getUTCDate() - 1); } else { end.setUTCMonth(end.getUTCMonth() + 1); end.setUTCDate(end.getUTCDate() - 1); }
    filters.push({ col: w.group_by, op: 'between', value: p.x.slice(0, 10), value2: end.toISOString().slice(0, 10) });
  } else {
    const f = p.x === '' || p.x == null ? { col: w.group_by, op: 'blank' } : { col: w.group_by, op: 'eq', value: p.x };
    if (!filters.some(x => x.col === f.col && x.op === f.op && String(x.value ?? '') === String(f.value ?? ''))) filters.push(f);
  }
  pendingRecords = { filters };
  go(`/db/${ctx.dbid}/records/${t.id}`);
}

async function relationshipsDrawer(ctx) {
  const body = h('div');
  const d = drawer('Saved relationships', body);
  const load = async () => {
    const r = await GET(`/ui-api/databases/${ctx.dbid}/relationships`);
    const lt = sel(ctx.tables.map(t => [t.id, t.name]), ctx.tables[0]?.id), rt = sel(ctx.tables.map(t => [t.id, t.name]), ctx.tables[1]?.id || ctx.tables[0]?.id);
    const lc = h('select'), rc = h('select');
    const fillCols = (s, tid) => mount(s, ctx.tables.find(t => t.id == tid).columns.map(c => h('option', { value: c.col }, c.name)));
    lt.onchange = () => fillCols(lc, lt.value); rt.onchange = () => fillCols(rc, rt.value);
    fillCols(lc, lt.value); fillCols(rc, rt.value);
    const name = h('input', { placeholder: 'e.g. Orders → Customers' });
    mount(body, h('div', { class: 'small muted mb' }, 'Relationships let widgets group by a column of a related table (LEFT JOIN on the published versions). Only users with access to this database can use them.'),
      h('table', { class: 'tbl mb' }, h('tbody', null, r.relationships.map(x => h('tr', null, h('td', null, x.name), h('td', { class: 'mono small' }, `${x.left_table}.${x.left_col} = ${x.right_table}.${x.right_col}`),
        h('td', null, h('button', { class: 'link', onclick: () => DEL(`/ui-api/databases/${ctx.dbid}/relationships/${x.id}`).then(load).catch(fail) }, 'Delete')))))),
      h('div', { class: 'form' }, field('Name', name), h('div', { class: 'row' }, lt, lc, '=', rt, rc),
        h('button', { class: 'primary', onclick: () => POST(`/ui-api/databases/${ctx.dbid}/relationships`, { name: name.value || undefined, left_table_id: +lt.value, left_col: lc.value, right_table_id: +rt.value, right_col: rc.value }).then(load).catch(fail) }, 'Add relationship')));
  };
  load().catch(e => mount(body, errBox(e)));
}

// =======================================================================================
// Records
// =======================================================================================
async function tabRecords(el, ctx) {
  const { dbid, tid } = ctx;
  const t = ctx.tables.find(x => x.id === tid);
  if (!t) { mount(el, h('div', { class: 'empty' }, 'Select a table')); return; }
  const st = { filters: [], sort: null, q: '', page: 1, per_page: 50, columns: t.columns.slice(0, 12).map(c => c.col), selected: new Set() };
  if (pendingRecords) { st.filters = pendingRecords.filters; pendingRecords = null; }
  const toolbar = h('div', { class: 'row mb' }), fbar = h('div', { class: 'filters' }), gridEl = h('div'), pager = h('div', { class: 'pager' });
  let views = [], last = null;
  const q = h('input', { placeholder: 'Search text columns…', style: { width: '220px' } });
  q.addEventListener('keydown', e => { if (e.key === 'Enter') { st.q = q.value; st.page = 1; load(); } });
  const renderToolbar = () => mount(toolbar, q,
    sel([['', 'Saved views…'], ...views.filter(v => v.table_id === tid).map(v => [v.id, v.name + (v.user_id ? '' : ' (shared)')])], '', { onchange: e => { const v = views.find(x => x.id == e.target.value); if (v) { st.columns = v.config.columns.length ? v.config.columns : st.columns; st.filters = v.config.filters; st.sort = v.config.sort; st.q = v.config.q || ''; q.value = st.q; st.page = 1; renderFilters(); load(); } } }),
    h('button', { onclick: saveView }, 'Save view'), h('button', { onclick: columnPicker }, 'Columns'), h('div', { class: 'sp' }),
    st.selected.size ? h('span', { class: 'muted' }, `${st.selected.size} selected`) : null,
    ctx.info.permissions.can_export ? h('button', { class: 'primary', onclick: exportDialog }, 'Export…') : null);
  const renderFilters = () => {
    clear(fbar);
    fbar.appendChild(h('span', { class: 'small muted' }, 'Filters'));
    st.filters.forEach((f, i) => {
      const c = t.columns.find(x => x.col === f.col);
      const type = c?.type || 'String';
      const it = type === 'Date' ? 'date' : 'text';
      fbar.appendChild(h('span', { class: 'fchip' },
        sel(t.columns.map(c => [c.col, c.name]), f.col, { onchange: e => { f.col = e.target.value; f.op = opsFor(t.columns.find(x => x.col === f.col).type)[0][0]; renderFilters(); } }),
        sel(opsFor(type), f.op, { onchange: e => { f.op = e.target.value; renderFilters(); } }),
        !['blank', 'not_blank'].includes(f.op) ? h('input', { type: it, value: Array.isArray(f.values) ? f.values.join(',') : (f.value ?? ''), style: { width: '120px' }, onchange: e => { if (f.op === 'in') f.values = e.target.value.split(',').map(s => s.trim()); else f.value = e.target.value; } }) : null,
        f.op === 'between' ? h('input', { type: it, value: f.value2 ?? '', style: { width: '120px' }, onchange: e => { f.value2 = e.target.value; } }) : null,
        h('button', { class: 'link', onclick: () => { st.filters.splice(i, 1); renderFilters(); st.page = 1; load(); } }, '✕')));
    });
    fbar.append(h('button', { class: 'sm', onclick: () => { st.filters.push({ col: t.columns[0].col, op: opsFor(t.columns[0].type)[0][0] }); renderFilters(); } }, '+ Filter'),
      h('button', { class: 'sm primary', onclick: () => { st.page = 1; load(); } }, 'Apply'),
      st.filters.length ? h('button', { class: 'sm link', onclick: () => { st.filters = []; renderFilters(); st.page = 1; load(); } }, 'Clear') : '');
  };
  const load = async () => {
    gridEl.style.opacity = .5;
    try {
      const r = await POST(`/ui-api/databases/${dbid}/tables/${tid}/records`, { filters: st.filters, sort: st.sort, q: st.q, page: st.page, per_page: st.per_page, columns: st.columns });
      last = r;
      const allOnPage = r.rows.length && r.rows.every(x => st.selected.has(x._rid));
      mount(gridEl, h('div', { class: 'tblwrap', style: { maxHeight: 'calc(100vh - 330px)' } }, h('table', { class: 'tbl' },
        h('thead', null, h('tr', null, h('th', null, h('input', { type: 'checkbox', checked: allOnPage, title: 'Select page', onchange: e => { r.rows.forEach(x => e.target.checked ? st.selected.add(x._rid) : st.selected.delete(x._rid)); load(); renderToolbar(); } })),
          h('th', null, 'Record ID'), r.columns.map(c => h('th', { class: 'sortable' + (['Int64', 'Float64', 'Decimal'].includes(c.type) ? ' num' : ''), title: c.type, onclick: () => { st.sort = { col: c.col, dir: st.sort?.col === c.col && st.sort.dir === 'asc' ? 'desc' : 'asc' }; load(); } },
            c.name, st.sort?.col === c.col ? (st.sort.dir === 'asc' ? ' ▲' : ' ▼') : '')))),
        h('tbody', null, r.rows.map(row => h('tr', { class: 'click' + (st.selected.has(row._rid) ? ' sel' : ''), onclick: e => { if (e.target.type !== 'checkbox') window.DC.recordDrawer(dbid, tid, row._rid); } },
          h('td', null, h('input', { type: 'checkbox', checked: st.selected.has(row._rid), onchange: e => { e.target.checked ? st.selected.add(row._rid) : st.selected.delete(row._rid); renderToolbar(); e.target.closest('tr').classList.toggle('sel', e.target.checked); } })),
          h('td', { class: 'mono small' }, row._rid), r.columns.map(c => h('td', { class: ['Int64', 'Float64', 'Decimal'].includes(c.type) ? 'num' : '', title: row[c.col] ?? '' }, fmt.cell(row[c.col])))))))),
        !r.rows.length ? h('div', { class: 'empty' }, 'No records match these filters.') : null);
      const pages = r.total != null ? Math.max(1, Math.ceil(r.total / r.per_page)) : null;
      mount(pager, h('button', { class: 'sm', disabled: st.page <= 1, onclick: () => { st.page--; load(); } }, '‹ Prev'),
        `Page ${fmt.n(st.page)}${pages ? ' of ' + fmt.n(pages) : ''}`, h('button', { class: 'sm', disabled: pages ? st.page >= pages : r.rows.length < r.per_page, onclick: () => { st.page++; load(); } }, 'Next ›'),
        sel([25, 50, 100, 250, 500], st.per_page, { onchange: e => { st.per_page = +e.target.value; st.page = 1; load(); } }), 'per page ·',
        r.total != null ? `${fmt.n(r.total)} matching record(s)` : 'count timed out (narrow filters for an exact total)', `· ${r.ms} ms · data v${r.version.version_no}`);
    } catch (e) { mount(gridEl, errBox(e)); }
    gridEl.style.opacity = 1;
  };
  function columnPicker() {
    const boxes = t.columns.map(c => h('label', { class: 'row' }, h('input', { type: 'checkbox', value: c.col, checked: st.columns.includes(c.col) }), c.name, h('span', { class: 'tiny muted' }, c.type)));
    const d = drawer('Columns', h('div', null, h('div', { class: 'row mb' }, h('button', { class: 'sm', onclick: () => boxes.forEach(b => b.firstChild.checked = true) }, 'All'), h('button', { class: 'sm', onclick: () => boxes.forEach(b => b.firstChild.checked = false) }, 'None')), boxes),
      [h('button', { class: 'primary', onclick: () => { st.columns = boxes.filter(b => b.firstChild.checked).map(b => b.firstChild.value); d.close(); load(); } }, 'Apply')]);
  }
  async function saveView() {
    const name = prompt('View name');
    if (!name) return;
    const shared = S.me.role !== 'viewer' && confirm('Share this view with everyone who can access the database? (Cancel = private)');
    try { views = (await POST(`/ui-api/databases/${dbid}/views`, { name, table_id: tid, shared, config: { columns: st.columns, filters: st.filters, sort: st.sort, q: st.q } })).views; renderToolbar(); toast('View saved'); } catch (e) { fail(e); }
  }
  function exportDialog() {
    let scope = st.selected.size ? 'selected' : (st.filters.length || st.q ? 'filtered' : 'full');
    let format = 'csv';
    const boxes = t.columns.map(c => h('label', { class: 'row' }, h('input', { type: 'checkbox', value: c.col, checked: st.columns.includes(c.col) }), c.name));
    const summary = h('div', { class: 'alert info' });
    const upd = () => {
      const n = scope === 'selected' ? st.selected.size : scope === 'filtered' ? last?.total : t.row_count;
      mount(summary, h('div', null, h('b', null, 'Scope: '), scope === 'selected' ? `${st.selected.size} selected row(s)` : scope === 'filtered' ? `all filtered results (${n != null ? fmt.n(n) : 'unknown'} rows)` : `full table (${fmt.n(t.row_count)} rows)`),
        scope === 'filtered' ? h('div', { class: 'small' }, 'Filters: ', st.filters.length ? st.filters.map(f => `${f.col} ${f.op} ${f.value ?? ''}${f.value2 ? '…' + f.value2 : ''}`).join('; ') : 'none', st.q ? ` · text "${st.q}"` : '') : null,
        h('div', { class: 'small' }, `Columns: ${boxes.filter(b => b.firstChild.checked).length} · Format: ${format.toUpperCase()} · Data version v${last?.version.version_no} is frozen when you queue the export.`),
        format === 'xlsx' && n > 200000 ? h('div', { class: 'small', style: { color: 'var(--red-700)' } }, 'XLSX is for smaller reports; use CSV or Parquet for this many rows.') : null);
    };
    const scopeSeg = h('div', { class: 'seg' }), fmtSeg = h('div', { class: 'seg' });
    const segs = () => {
      mount(scopeSeg, [['selected', 'Selected rows'], ['filtered', 'Filtered results'], ['full', 'Full table']].map(([k, l]) => h('button', { class: scope === k ? 'on' : '', disabled: k === 'selected' && !st.selected.size, onclick: () => { scope = k; segs(); } }, l)));
      mount(fmtSeg, ['csv', 'xlsx', 'parquet'].map(k => h('button', { class: format === k ? 'on' : '', onclick: () => { format = k; segs(); } }, k.toUpperCase())));
      upd();
    };
    boxes.forEach(b => b.firstChild.addEventListener('change', upd));
    const d = drawer('Export records', h('div', { class: 'form' }, field('Scope', scopeSeg), field('Format', fmtSeg), field('Columns', h('div', { class: 'fileList', style: { padding: '6px', maxHeight: '220px' } }, boxes)), summary),
      [h('button', { class: 'primary', onclick: async () => {
        try {
          const r = await POST(`/ui-api/databases/${dbid}/exports`, { table_id: tid, format, scope, columns: boxes.filter(b => b.firstChild.checked).map(b => b.firstChild.value), filters: st.filters, q: st.q, sort: st.sort, ids: [...st.selected] });
          d.close(); toast(`Export queued as job #${r.job_id}. Download it from Job Center or the Exports tab.`);
        } catch (e) { fail(e); }
      } }, 'Queue export')]);
    segs();
  }
  GET(`/ui-api/databases/${dbid}/views`).then(r => { views = r.views; renderToolbar(); }).catch(() => {});
  renderToolbar(); renderFilters();
  mount(el, toolbar, fbar, gridEl, pager);
  load();
}

// =======================================================================================
// Schema
// =======================================================================================
async function tabSchema(el, ctx) {
  const t = ctx.tables.find(x => x.id === ctx.tid);
  if (!t) { mount(el, h('div', { class: 'empty' }, 'Select a table')); return; }
  const load = async () => {
    const r = await GET(`/ui-api/databases/${ctx.dbid}/tables/${t.id}/schema`);
    mount(el, h('div', { class: 'card' }, h('div', { class: 'row mb' }, h('h2', { style: { margin: 0 } }, r.table.name), h('span', { class: 'muted' }, `${fmt.n(r.table.row_count)} rows · v${r.table.version_no}`), r.table.physical ? h('span', { class: 'tiny muted mono' }, 'ClickHouse: ' + r.table.physical) : null),
      h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['Column', 'Field id', 'Source', 'Type', 'Storage type', 'Search', 'Visibility', ''].map(x => h('th', null, x)))),
        h('tbody', null, r.columns.map(c => h('tr', null, h('td', null, h('b', null, c.name)), h('td', { class: 'mono' }, c.col), h('td', { class: 'small muted' }, c.source || ''), h('td', null, c.type, c.format ? h('span', { class: 'tiny muted' }, ' ' + c.format) : null),
          h('td', { class: 'mono small' }, c.ch_type), h('td', null, c.search.map(s => h('span', { class: 'tag' }, s.id_type + (s.enabled ? '' : ' (off)')))),
          h('td', null, c.hidden ? h('span', { class: 'badge warn' }, 'hidden (admins only)') : 'visible'),
          h('td', null, ctx.info.permissions.is_admin ? h('button', { class: 'sm', onclick: () => PATCH(`/ui-api/databases/${ctx.dbid}/tables/${t.id}/columns`, { col: c.col, hidden: !c.hidden }).then(load).catch(fail) }, c.hidden ? 'Unhide' : 'Hide') : null)))))));
  };
  load().catch(e => mount(el, errBox(e)));
}

// =======================================================================================
// Data Quality
// =======================================================================================
async function tabQuality(el, ctx) {
  const r = await GET(`/ui-api/databases/${ctx.dbid}/quality`);
  const head = h('div', { class: 'row mb' }, h('span', { class: 'muted' }, 'Profiles are computed after each publish. Each metric is labelled exact, approximate or sampled.'), h('div', { class: 'sp' }),
    r.refresh_job ? h('span', { class: 'small muted' }, 'last refresh job #' + r.refresh_job.id + ' ', badge(r.refresh_job.status)) : null,
    h('button', { onclick: () => POST(`/ui-api/databases/${ctx.dbid}/quality/refresh`).then(x => toast('Refresh queued as job #' + x.job_id)).catch(fail) }, 'Recompute'));
  mount(el, head, r.tables.map(t => {
    const p = t.profile;
    if (!p) return h('div', { class: 'card' }, h('h2', null, t.table), h('div', { class: 'muted' }, 'Profile not computed yet (analytics refresh pending).'));
    const dupCol = sel(t.columns.map(c => [c.col, c.name]), t.columns.find(c => /email|mobile|phone|id/.test(c.col))?.col);
    const dupOut = h('div');
    return h('div', { class: 'card' },
      h('div', { class: 'row mb' }, h('h2', { style: { margin: 0 } }, t.table), h('span', { class: 'muted small' }, `data v${t.version_no} published ${fmt.date(t.published_at)} · profiled ${fmt.ago(t.computed_at)}`),
        p.sampled ? h('span', { class: 'badge warn' }, `top values sampled at ${p.sample_rate * 100}%`) : null),
      h('div', { class: 'grid g4 mb' },
        h('div', { class: 'stat' }, h('div', { class: 'l' }, 'Rows ', kindBadge(p.row_count_kind)), h('div', { class: 'v' }, fmt.n(p.row_count))),
        h('div', { class: 'stat' }, h('div', { class: 'l' }, 'Rejected at import ', kindBadge('exact')), h('div', { class: 'v' }, fmt.n(p.rejected_rows)), h('a', { class: 'small', href: `#/db/${ctx.dbid}/history` }, 'View reasons')),
        h('div', { class: 'stat' }, h('div', { class: 'l' }, 'Columns'), h('div', { class: 'v' }, p.columns.length)),
        h('div', null, h('div', { class: 'small muted' }, 'Duplicates by field'), h('div', { class: 'row' }, dupCol, h('button', { class: 'sm', onclick: async () => {
          mount(dupOut, h('span', { class: 'muted small' }, 'Checking…'));
          try { const d = await POST(`/ui-api/databases/${ctx.dbid}/tables/${t.table_id}/duplicates`, { col: dupCol.value });
            mount(dupOut, h('div', { class: 'small' }, `${fmt.n(d.duplicate_values)} duplicated value(s) across ${fmt.n(d.duplicate_rows)} rows `, kindBadge(d.kind)),
              h('table', { class: 'tbl' }, h('tbody', null, d.top.slice(0, 8).map(x => h('tr', null, h('td', { class: 'small' }, x.value), h('td', { class: 'num small' }, fmt.n(x.n)))))));
          } catch (e) { mount(dupOut, errBox(e)); }
        } }, 'Check')), dupOut)),
      p.trend ? h('div', { class: 'mb' }, h('h3', null, `Rows by month (${p.trend.name}) `, kindBadge(p.trend.kind)), h('div', { style: { height: '160px' } }, lineChart(p.trend.points))) : null,
      h('div', { class: 'tblwrap' }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['Column', 'Type', 'Missing', 'Invalid', 'Distinct', 'Min', 'Max', 'Top values'].map(x => h('th', null, x)))),
        h('tbody', null, p.columns.map(c => h('tr', null, h('td', null, h('b', null, c.name)), h('td', { class: 'small' }, c.type),
          h('td', { class: 'num' }, fmt.n(c.blank), h('div', { class: 'tiny muted' }, fmt.pct(c.blank, p.row_count))),
          h('td', { class: 'num' }, c.invalid != null ? [fmt.n(c.invalid), h('div', { class: 'tiny muted' }, `not a valid ${c.search_type}`)] : h('span', { class: 'muted' }, '—')),
          h('td', { class: 'num' }, fmt.n(c.distinct), ' ', c.distinct_kind !== 'exact' ? kindBadge(c.distinct_kind) : null),
          h('td', { class: 'small' }, c.min ?? ''), h('td', { class: 'small' }, c.max ?? ''),
          h('td', { class: 'small' }, (c.top_values_kind || '').startsWith('skipped') ? h('span', { class: 'muted' }, 'mostly unique values') : c.top_values?.length && c.top_values[0].count <= 1 ? h('span', { class: 'muted' }, 'no value repeats') : (c.top_values || []).slice(0, 4).map(v => h('div', { class: 'row nowrap' }, h('div', { class: 'hbar', style: { width: '60px' } }, h('i', { style: { width: (100 * v.count / Math.max(1, c.top_values[0].count)) + '%' } })),
            h('span', { class: 'sample', title: v.value }, v.value === '' ? '(blank)' : v.value), h('span', { class: 'muted' }, fmt.n(v.count)))))))))));
  }));
}

// =======================================================================================
// Exports tab
// =======================================================================================
async function tabExports(el, ctx) {
  let timer;
  const load = async () => {
    try {
      const r = await GET(`/ui-api/databases/${ctx.dbid}/exports`);
      mount(el, r.exports.length ? h('div', { class: 'tblwrap' }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['#', 'Table / dashboard', 'Scope', 'Format', 'Columns', 'Data version', 'Status', 'Rows', 'Size', 'Created', ''].map(x => h('th', null, x)))),
        h('tbody', null, r.exports.map(e => h('tr', null, h('td', null, e.id), h('td', null, e.table_name || (e.dashboard_id ? 'Dashboard #' + e.dashboard_id : '')), h('td', null, e.scope, e.filters?.length ? h('div', { class: 'tiny muted' }, `${e.filters.length} filter(s)`) : null),
          h('td', null, e.format.toUpperCase()), h('td', { class: 'small' }, e.columns ? e.columns.length : '—'), h('td', null, e.version_no ? 'v' + e.version_no : '—'),
          h('td', null, badge(e.status), e.error ? h('div', { class: 'tiny', style: { color: 'var(--red-700)' } }, e.error.slice(0, 120)) : null,
            e.status === 'running' && e.progress ? h('div', { class: 'tiny muted' }, `${fmt.n(e.progress.rows)} rows${e.progress.total_rows ? ' / ' + fmt.n(e.progress.total_rows) : ''}`) : null),
          h('td', { class: 'num' }, fmt.n(e.row_count)), h('td', { class: 'num' }, fmt.bytes(e.size_bytes)), h('td', { class: 'nowrap' }, fmt.ago(e.created_at)),
          h('td', null, e.status === 'succeeded' ? h('a', { href: `${BASE}/ui-api/exports/${e.id}/download` }, 'Download') : e.job_id ? h('a', { href: `#/jobs/${e.job_id}` }, 'Job') : null)))))) :
        h('div', { class: 'card empty' }, 'No exports yet. Use Export… on the Records tab or Export PDF on a dashboard.'));
      if (r.exports.some(e => ['queued', 'running'].includes(e.status))) timer = setTimeout(load, 2500);
    } catch (e) { mount(el, errBox(e)); }
  };
  ctx.cleanups.push(() => clearTimeout(timer));
  load();
}

// =======================================================================================
// Import History
// =======================================================================================
async function tabHistory(el, ctx) {
  const r = await GET(`/ui-api/databases/${ctx.dbid}/versions`);
  mount(el, r.versions.length ? r.versions.map(v => h('div', { class: 'card' },
    h('div', { class: 'row' }, h('h2', { style: { margin: 0 } }, `Version ${v.version_no}`), badge(v.status), v.is_active ? h('span', { class: 'badge ok' }, 'active') : null, h('span', { class: 'muted small' }, v.mode),
      h('div', { class: 'sp' }), h('span', { class: 'small muted' }, `created ${fmt.date(v.created_at)}${v.published_at ? ' · published ' + fmt.date(v.published_at) : ''}`),
      v.job_id ? h('a', { href: `#/jobs/${v.job_id}` }, `job #${v.job_id}`) : null,
      ctx.info.permissions.can_edit && v.status === 'ready' ? h('button', { class: 'primary sm', onclick: () => POST(`/ui-api/databases/${ctx.dbid}/versions/${v.id}/publish`).then(x => toast('Publish queued (job #' + x.job_id + ')')).catch(fail) }, 'Publish') : null,
      ctx.info.permissions.can_edit && v.status === 'superseded' ? h('button', { class: 'sm', onclick: () => confirm(`Roll back to version ${v.version_no}? UI and API switch atomically.`) && POST(`/ui-api/databases/${ctx.dbid}/versions/${v.id}/publish`).then(x => toast('Rollback queued (job #' + x.job_id + ')')).catch(fail) }, 'Roll back to this') : null),
    h('div', { class: 'small muted mt' }, `${v.tables} table(s) · ${fmt.n(v.rows_loaded)} rows loaded`, v.summary?.rejected ? ` · ${fmt.n(v.summary.rejected)} rejected` : '', v.error ? ' · ' : '', v.error ? h('span', { style: { color: 'var(--red-700)' } }, v.error) : null),
    v.summary?.tables ? h('div', { class: 'small mt' }, Object.entries(v.summary.tables).map(([n, s]) => h('span', { class: 'tag' }, `${n}: ${fmt.n(s.rows)} rows, ${fmt.n(s.rejected)} rejected, ${fmt.n(s.index_entries)} index entries`))) : null,
    v.files.length ? h('details', { class: 'mt' }, h('summary', null, `${v.files.length} file(s) / source(s)`), h('table', { class: 'tbl mt' }, h('thead', null, h('tr', null, ['Source', 'Table', 'Status', 'Size', 'Rows', 'Rejected'].map(x => h('th', null, x)))),
      h('tbody', null, v.files.map(f => h('tr', null, h('td', { class: 'mono small' }, f.path.split('/').pop()), h('td', null, f.table_name), h('td', null, badge(f.status)), h('td', { class: 'num' }, fmt.bytes(f.size_bytes)), h('td', { class: 'num' }, fmt.n(f.rows_committed)), h('td', { class: 'num' }, fmt.n(f.rows_rejected))))))) : null,
    (v.summary?.rejected || v.files.some(f => f.rows_rejected > 0)) ? h('button', { class: 'sm mt', onclick: () => rejectsDrawer(ctx, v) }, 'Rejected rows') : null)) :
    h('div', { class: 'card empty' }, 'No imports yet.'));
}

async function rejectsDrawer(ctx, v) {
  const d = drawer(`Rejected rows — version ${v.version_no}`, h('div', { class: 'muted' }, 'Loading…'), null, { wide: true });
  try {
    const r = await GET(`/ui-api/databases/${ctx.dbid}/versions/${v.id}/rejects`);
    mount(d.body, h('h3', null, 'Reasons'), h('table', { class: 'tbl mb' }, h('tbody', null, r.reasons.map(x => h('tr', null, h('td', null, x.reason), h('td', { class: 'num' }, fmt.n(x.n)))))),
      h('h3', null, 'Rows (first 100 stored)'), h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['File', 'Line / ref', 'Reason', 'Raw'].map(x => h('th', null, x)))),
        h('tbody', null, r.rejects.map(x => h('tr', null, h('td', { class: 'small mono' }, x.source), h('td', { class: 'num' }, x.ref), h('td', { class: 'small' }, x.reason), h('td', { class: 'mono tiny' }, (x.raw || '').slice(0, 200)))))));
  } catch (e) { mount(d.body, errBox(e)); }
}

// =======================================================================================
// Search settings
// =======================================================================================
async function tabSearch(el, ctx) {
  const load = async () => {
    const r = await GET(`/ui-api/databases/${ctx.dbid}/search-settings`);
    mount(el, h('div', { class: 'alert info' }, 'Fields mapped to Mobile or Email feed the shared lookup index. Disabling a field takes effect immediately; adding a field or changing its country builds a new index generation in the background, and searches keep using the current index until it is published.'),
      h('div', { class: 'card mb row' }, h('b', null, 'Global Search / API: '), r.search_enabled ? h('span', { class: 'badge ok' }, 'enabled') : h('span', { class: 'badge' }, 'disabled'),
        h('span', { class: 'muted' }, `· local numbers default to ${r.phone_country || 'the global default (' + (S.defaultCountry || 'IN') + ')'}`), h('div', { class: 'sp' }),
        ctx.info.permissions.can_edit ? h('button', { onclick: () => PATCH(`/ui-api/databases/${ctx.dbid}`, { search_enabled: !r.search_enabled }).then(load).catch(fail) }, r.search_enabled ? 'Disable search' : 'Enable search') : null),
      r.reindex_jobs.length ? h('div', { class: 'small muted mb' }, 'Index rebuilds: ', r.reindex_jobs.map(j => h('a', { href: '#/jobs/' + j.id, style: { marginRight: '8px' } }, `#${j.id} ${j.status}`))) : null,
      r.tables.map(t => {
        const rows = t.columns.map(c => {
          const m = t.fields.find(f => f.col === c.col && f.enabled);
          const role = sel([['', '—'], ['mobile', 'Mobile'], ['email', 'Email']], m?.id_type || '');
          const country = sel([['', 'default'], ...r.countries], m?.country || '');
          return { c, role, country };
        });
        return h('div', { class: 'card' }, h('div', { class: 'row mb' }, h('h2', { style: { margin: 0 } }, t.table), h('span', { class: 'muted small' }, `${t.index_entries != null ? fmt.n(t.index_entries) : '—'} lookup entries in the published index`), h('div', { class: 'sp' }),
          ctx.info.permissions.can_edit ? h('button', { class: 'primary', onclick: async () => {
            const fields = rows.filter(x => x.role.value).map(x => ({ col: x.c.col, id_type: x.role.value, country: x.role.value === 'mobile' ? x.country.value || null : null, enabled: true }));
            try { const res = await PUT(`/ui-api/databases/${ctx.dbid}/search-settings`, { table_id: t.table_id, fields }); toast(res.reindex_job_id ? `Saved; index rebuild queued (job #${res.reindex_job_id})` : 'Saved'); load(); } catch (e) { fail(e); }
          } }, 'Save mapping') : null),
          h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['Column', 'Type', 'Lookup as', 'Phone country'].map(x => h('th', null, x)))),
            h('tbody', null, rows.map(x => h('tr', null, h('td', null, x.c.name, h('span', { class: 'tiny muted mono' }, ' ' + x.c.col)), h('td', { class: 'small' }, x.c.type), h('td', null, x.role), h('td', null, x.country))))));
      }));
  };
  load().catch(e => mount(el, errBox(e)));
}
})();
