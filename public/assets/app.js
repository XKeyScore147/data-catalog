/* Data Catalog portal — single-page UI (vanilla JS, no build step). */
(() => {
'use strict';
const BASE = document.body.dataset.base || '';
const S = { me: null, csrf: null, dbCache: {}, poll: null };

// ---------------------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------------------
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'html') el.innerHTML = v;
    else if (k === 'value') el.value = v;
    else if (k === 'checked' || k === 'disabled' || k === 'selected') el[k] = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat(Infinity)) {
    if (k == null || k === false) continue;
    el.appendChild(k instanceof Node ? k : document.createTextNode(String(k)));
  }
  return el;
}
const svgNS = 'http://www.w3.org/2000/svg';
function s(tag, attrs, ...kids) {
  const el = document.createElementNS(svgNS, tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v != null) { if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else el.setAttribute(k, v); }
  kids.flat().forEach(k => k != null && el.appendChild(k instanceof Node ? k : document.createTextNode(String(k))));
  return el;
}
const clear = el => { while (el.firstChild) el.removeChild(el.firstChild); return el; };
const mount = (el, ...kids) => { clear(el); kids.flat(Infinity).forEach(k => { if (k == null || k === false || k === '') return; el.appendChild(k instanceof Node ? k : document.createTextNode(String(k))); }); return el; };
function sel(options, value, attrs = {}) {
  return h('select', attrs, options.map(o => {
    const [v, l] = Array.isArray(o) ? o : [o, o];
    return h('option', { value: v, selected: String(v) === String(value ?? '') }, l);
  }));
}
function field(label, input, hint) { return h('label', { class: 'f' }, h('span', null, label), input, hint ? h('small', { class: 'muted' }, hint) : null); }

// ---------------------------------------------------------------------------------------
// formatting
// ---------------------------------------------------------------------------------------
const nf = new Intl.NumberFormat();
const fmt = {
  n: v => v == null || v === '' ? '—' : (isNaN(+v) ? String(v) : nf.format(+v)),
  bytes: b => { if (b == null) return '—'; b = +b; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (b >= 1024 && i < 4) { b /= 1024; i++; } return (i ? b.toFixed(1) : b) + ' ' + u[i]; },
  date: d => d ? new Date(d).toLocaleString() : '—',
  ago: d => { if (!d) return '—'; const s = (Date.now() - new Date(d)) / 1000; if (s < 60) return Math.round(s) + 's ago'; if (s < 3600) return Math.round(s / 60) + 'm ago'; if (s < 86400) return Math.round(s / 3600) + 'h ago'; return new Date(d).toLocaleDateString(); },
  dur: s => { if (s == null) return '—'; s = Math.round(s); if (s < 60) return s + 's'; if (s < 3600) return Math.floor(s / 60) + 'm ' + (s % 60) + 's'; return Math.floor(s / 3600) + 'h ' + Math.floor(s % 3600 / 60) + 'm'; },
  pct: (a, b) => b ? (100 * a / b).toFixed(a / b < 0.01 && a ? 2 : 1) + '%' : '—',
  cell: v => v == null ? h('span', { class: 'null' }, 'null') : (typeof v === 'object' ? JSON.stringify(v) : String(v)),
};
const badge = (status, cls) => h('span', { class: `badge b-${status} ${cls || ''}` }, status);
const kindBadge = k => h('span', { class: 'badge kind', title: k === 'exact' ? 'Exact value' : k === 'approximate' ? 'Approximate (HyperLogLog / estimate)' : 'Computed on a sample' }, k);

// ---------------------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------------------
async function api(method, path, body, opts = {}) {
  const headers = { 'Accept': 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET' && S.csrf) headers['X-CSRF-Token'] = S.csrf;
  const res = await fetch(BASE + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
  let data = null;
  try { data = await res.json(); } catch (e) { /* non-json */ }
  if (!res.ok) {
    if (res.status === 401 && !opts.noRedirect && path !== '/ui-api/login') { S.me = null; renderLogin(); }
    const err = new Error(data?.error?.message || `HTTP ${res.status}`);
    err.status = res.status; err.data = data;
    throw err;
  }
  return data;
}
const GET = (p, o) => api('GET', p, undefined, o), POST = (p, b) => api('POST', p, b ?? {}), PUT = (p, b) => api('PUT', p, b), PATCH = (p, b) => api('PATCH', p, b), DEL = p => api('DELETE', p);
const qs = o => { const p = new URLSearchParams(); Object.entries(o).forEach(([k, v]) => v != null && v !== '' && p.set(k, v)); const s = p.toString(); return s ? '?' + s : ''; };

function toast(msg, err) {
  const t = h('div', { class: 'toast' + (err ? ' err' : '') }, msg);
  document.body.appendChild(t);
  setTimeout(() => t.remove(), err ? 6000 : 3000);
}
const fail = e => { console.error(e); toast(e.message || String(e), true); };
function errBox(e) {
  const box = h('div', { class: 'alert err' }, e.message);
  (e.data?.error?.storage_errors || []).forEach(se => box.appendChild(h('div', { class: 'small' }, 'Fix: ' + se.fix)));
  return box;
}

// drawer (side panel)
function drawer(title, body, footer, opts = {}) {
  const bg = h('div', { class: 'drawer-bg' });
  const close = () => { bg.remove(); d.remove(); opts.onClose && opts.onClose(); document.removeEventListener('keydown', esc); };
  const esc = e => e.key === 'Escape' && close();
  const d = h('div', { class: 'drawer' + (opts.wide ? ' wide' : '') },
    h('div', { class: 'dh' }, h('h2', { style: { margin: 0, flex: 1 } }, title), h('button', { class: 'link', onclick: close, 'aria-label': 'Close' }, '✕')),
    h('div', { class: 'db' }, body), footer ? h('div', { class: 'df' }, footer) : null);
  bg.addEventListener('click', close);
  document.addEventListener('keydown', esc);
  document.body.append(bg, d);
  return { close, el: d, body: d.querySelector('.db') };
}

// tooltip
const tip = h('div', { class: 'tip', style: { display: 'none' } });
document.body.appendChild(tip);
window.addEventListener('hashchange', () => { tip.style.display = 'none'; });
const showTip = (e, text) => { tip.textContent = text; tip.style.display = 'block'; tip.style.left = (e.clientX + 12) + 'px'; tip.style.top = (e.clientY - 28) + 'px'; };
const hideTip = () => { tip.style.display = 'none'; };

// ---------------------------------------------------------------------------------------
// Charts (single series: one hue, thin marks, rounded data ends, hover tooltips)
// ---------------------------------------------------------------------------------------
function niceMax(v) { if (v <= 0) return 1; const p = Math.pow(10, Math.floor(Math.log10(v))); const n = v / p; return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p; }
const short = v => { v = +v; const a = Math.abs(v); return a >= 1e9 ? (v / 1e9).toFixed(1) + 'B' : a >= 1e6 ? (v / 1e6).toFixed(1) + 'M' : a >= 1e4 ? (v / 1e3).toFixed(0) + 'k' : nf.format(Math.round(v * 100) / 100); };

function barChart(points, { onClick } = {}) {
  // Horizontal bars (category labels stay readable), sorted by the server (desc). Drawn at real pixel size.
  if (!points.length) return h('div', { class: 'empty' }, 'No data');
  const wrap = h('div', { class: 'chart', style: { height: '100%', minHeight: '80px', overflowY: 'auto' } });
  const draw = (W, availH) => {
    clear(wrap);
    const rowH = 22, barH = 16, padR = 56, axisH = 20;
    const padL = Math.min(160, Math.max(60, Math.max(...points.map(p => Math.min(20, String(p.x ?? '∅').length))) * 6.5 + 10));
    const H = points.length * rowH + axisH;
    const max = niceMax(Math.max(...points.map(p => +p.y || 0)));
    const sx = v => padL + (W - padL - padR) * (Math.max(0, +v || 0) / max);
    const svg = s('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Bar chart' });
    const g = s('g', { class: 'grid' });
    const ticks = W - padL - padR > 320 ? 4 : 2;
    for (let i = 0; i <= ticks; i++) { const x = padL + (W - padL - padR) * i / ticks; g.appendChild(s('line', { x1: x, x2: x, y1: 0, y2: H - axisH + 2 })); g.appendChild(s('text', { x, y: H - 5, 'text-anchor': 'middle' }, short(max * i / ticks))); }
    svg.appendChild(g);
    points.forEach((p, i) => {
      const y = i * rowH + (rowH - barH) / 2, bw = Math.max(1, sx(p.y) - padL);
      const lab = String(p.x ?? '∅');
      svg.appendChild(s('text', { x: padL - 6, y: y + 12, 'text-anchor': 'end', class: 'lbl' }, lab.length > 20 ? lab.slice(0, 19) + '…' : lab));
      const r = Math.min(4, bw / 2);
      const path = `M${padL},${y} h${bw - r} a${r},${r} 0 0 1 ${r},${r} v${barH - 2 * r} a${r},${r} 0 0 1 ${-r},${r} h${-(bw - r)} z`;
      svg.appendChild(s('path', { d: path, class: 'bar', style: onClick ? 'cursor:pointer' : '',
        onmousemove: e => showTip(e, `${lab}: ${fmt.n(p.y)}`), onmouseleave: hideTip, onclick: () => onClick && onClick(p) }));
      if (i < 12) svg.appendChild(s('text', { x: padL + bw + 4, y: y + 12 }, short(p.y)));
    });
    wrap.appendChild(svg);
  };
  let last = 0;
  new ResizeObserver(([e]) => {
    const W = Math.floor(e.contentRect.width);
    if (W < 50 || W === last) return;
    last = W;
    draw(W, e.contentRect.height);
  }).observe(wrap);
  return wrap;
}

function lineChart(points, { onClick } = {}) {
  // Drawn at the container's real pixel size (redrawn on resize) so text and strokes are never stretched.
  if (!points.length) return h('div', { class: 'empty' }, 'No data');
  const wrap = h('div', { class: 'chart', style: { height: '100%', minHeight: '140px' } });
  const draw = (W, H) => {
    clear(wrap);
    const padL = 44, padR = 12, padT = 8, padB = 22;
    const max = niceMax(Math.max(...points.map(p => +p.y || 0)));
    const n = points.length;
    const sx = i => padL + (n === 1 ? (W - padL - padR) / 2 : (W - padL - padR) * i / (n - 1));
    const sy = v => padT + (H - padT - padB) * (1 - (+v || 0) / max);
    const svg = s('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Line chart' });
    const g = s('g', { class: 'grid' });
    for (let i = 0; i <= 4; i++) { const y = sy(max * i / 4); g.appendChild(s('line', { x1: padL, x2: W - padR, y1: y, y2: y })); g.appendChild(s('text', { x: padL - 4, y: y + 3, 'text-anchor': 'end' }, short(max * i / 4))); }
    const step = Math.max(1, Math.ceil(n / Math.max(2, Math.floor((W - padL - padR) / 90))));
    points.forEach((p, i) => {
      if (i % step !== 0 && i !== n - 1) return;
      if (i === n - 1 && i % step !== 0 && sx(i) - sx(i - (i % step)) < 80) return;
      g.appendChild(s('text', { x: sx(i), y: H - 6, 'text-anchor': i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle' }, String(p.x).slice(0, 10)));
    });
    svg.appendChild(g);
    svg.appendChild(s('path', { class: 'line', d: points.map((p, i) => (i ? 'L' : 'M') + sx(i) + ',' + sy(p.y)).join(' ') }));
    // markers when there are few points (a single point draws no line at all); 8px, ringed by the surface
    if (n <= 24) points.forEach((p, i) => svg.appendChild(s('circle', { cx: sx(i), cy: sy(p.y), r: 4, fill: '#0b7a75', stroke: '#fff', 'stroke-width': 2 })));
    const cross = s('line', { y1: padT, y2: H - padB, stroke: '#8e9b99', 'stroke-width': 1, style: 'display:none' });
    const dot = s('circle', { r: 4, fill: '#0b7a75', stroke: '#fff', 'stroke-width': 2, style: 'display:none' });
    svg.append(cross, dot);
    const hit = s('rect', { x: padL, y: 0, width: Math.max(0, W - padL - padR), height: H, fill: 'transparent', style: onClick ? 'cursor:pointer' : '' });
    const idxAt = e => { const r = svg.getBoundingClientRect(); const x = e.clientX - r.left; return Math.max(0, Math.min(n - 1, Math.round((x - padL) / ((W - padL - padR) / Math.max(1, n - 1))))); };
    hit.addEventListener('mousemove', e => { const i = idxAt(e); const p = points[i]; cross.setAttribute('x1', sx(i)); cross.setAttribute('x2', sx(i)); cross.style.display = ''; dot.setAttribute('cx', sx(i)); dot.setAttribute('cy', sy(p.y)); dot.style.display = ''; showTip(e, `${p.x}: ${fmt.n(p.y)}`); });
    hit.addEventListener('mouseleave', () => { cross.style.display = 'none'; dot.style.display = 'none'; hideTip(); });
    hit.addEventListener('click', e => onClick && onClick(points[idxAt(e)]));
    svg.appendChild(hit);
    wrap.appendChild(svg);
  };
  let last = '';
  new ResizeObserver(([e]) => {
    const W = Math.floor(e.contentRect.width), H = Math.floor(e.contentRect.height) || 200;
    if (W < 50 || `${W}x${H}` === last) return;
    last = `${W}x${H}`;
    draw(W, Math.max(120, H));
  }).observe(wrap);
  return wrap;
}

// ---------------------------------------------------------------------------------------
// Shell: header, nav, job indicator, router
// ---------------------------------------------------------------------------------------
const NAV = [['overview', 'Overview'], ['databases', 'Databases'], ['imports', 'Imports'], ['search', 'Global Search'], ['jobs', 'Job Center'], ['api', 'API Access'], ['settings', 'Settings']];
const ICON = {
  overview: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/>',
  databases: '<ellipse cx="12" cy="6" rx="7.5" ry="2.8"/><path d="M4.5 6v12c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8V6M4.5 12c0 1.5 3.4 2.8 7.5 2.8s7.5-1.3 7.5-2.8"/>',
  imports: '<path d="M12 3.5v11M7.5 10l4.5 4.5 4.5-4.5"/><path d="M4 14.5v3.5a2.5 2.5 0 0 0 2.5 2.5h11a2.5 2.5 0 0 0 2.5-2.5v-3.5"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5 20.5 20.5"/>',
  jobs: '<path d="M8.5 6.5h11M8.5 12h11M8.5 17.5h11"/><circle cx="4.5" cy="6.5" r="1"/><circle cx="4.5" cy="12" r="1"/><circle cx="4.5" cy="17.5" r="1"/>',
  api: '<circle cx="8" cy="15.5" r="4"/><path d="m11 12.5 8.5-8.5M16.5 7l2.5 2.5M14 9.5l2 2"/>',
  settings: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2.2"/><circle cx="9" cy="17" r="2.2"/>',
};
const icon = k => { const w = document.createElement('span'); w.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[k] || ''}</svg>`; return w.firstChild; };
let mainEl, jobIndEl;

function renderShell() {
  const app = document.getElementById('app');
  jobIndEl = h('div', { class: 'jobind', title: 'Background jobs', onclick: toggleJobPop }, h('span', { class: 'dot' }), h('span', { class: 'jt' }, 'No active jobs'));
  const hdr = h('header', { class: 'hdr' },
    h('a', { class: 'brand', href: '#/overview' }, h('i'), 'Data Catalog'),
    h('nav', { 'aria-label': 'Main' }, NAV.filter(([k]) => (k !== 'api' && k !== 'settings') || S.me.role === 'admin').map(([k, l]) => h('a', { href: '#/' + k, 'data-k': k }, icon(k), l))),
    h('div', { class: 'sp' }), jobIndEl, userMenu());
  mainEl = h('main');
  mount(app, hdr, mainEl, tabBar());
  // list tables marked .cards turn into one card per row on phones: each cell needs its column name
  new MutationObserver(() => mainEl.querySelectorAll('table.cards:not([data-labelled])').forEach(t => {
    t.dataset.labelled = '1';
    const names = [...t.querySelectorAll('thead th')].map(th => th.textContent.trim());
    t.querySelectorAll('tbody tr').forEach(tr => [...tr.children].forEach((td, i) => { if (names[i]) td.dataset.label = names[i]; }));
  })).observe(mainEl, { childList: true, subtree: true });
  pollJobs();
}

// phones: app-style tab bar at the bottom; the less used pages live under "More"
const TABS = [['overview', 'Overview'], ['databases', 'Databases'], ['search', 'Search'], ['jobs', 'Jobs']];
const MORE = ['imports', 'api', 'settings'];
function tabBar() {
  let sheet = null;
  const closeSheet = () => { if (sheet) { sheet.remove(); sheet = null; } };
  const more = h('button', { type: 'button', class: 'more', 'data-k': 'more', 'aria-label': 'More pages', onclick: () => {
    if (sheet) return closeSheet();
    const items = NAV.filter(([k]) => MORE.includes(k) && (k === 'imports' || S.me.role === 'admin'));
    sheet = h('div', { class: 'sheetbg', onclick: e => { if (e.target === sheet) closeSheet(); } },
      h('div', { class: 'sheet', role: 'menu' },
        h('div', { class: 'who' }, h('span', { class: 'avatar' }, (S.me.name || '?').trim().charAt(0).toUpperCase()), h('div', null, h('b', null, S.me.name), h('div', { class: 'tiny muted' }, `Signed in as ${S.me.role}`))),
        items.map(([k, l]) => h('a', { href: '#/' + k, onclick: closeSheet }, icon(k), l)),
        h('a', { href: '#', class: 'out', onclick: async e => { e.preventDefault(); await POST('/ui-api/logout'); location.hash = ''; location.reload(); } }, 'Sign out')));
    document.body.appendChild(sheet);
  } }, h('span', { class: 'dots' }, h('i'), h('i'), h('i')), h('span', null, 'More'));
  window.addEventListener('hashchange', closeSheet);
  return h('nav', { class: 'tabbar', 'aria-label': 'Main' }, TABS.map(([k, l]) => h('a', { href: '#/' + k, 'data-k': k }, icon(k), h('span', null, l))), more);
}

function userMenu() {
  let menu = null;
  const close = e => { if (menu && !wrap.contains(e.target)) { menu.remove(); menu = null; document.removeEventListener('click', close); } };
  const btn = h('button', { class: 'avatar', type: 'button', title: S.me.name, 'aria-label': 'Account menu', 'aria-haspopup': 'true', onclick: () => {
    if (menu) { menu.remove(); menu = null; return; }
    menu = h('div', { class: 'usermenu', role: 'menu' }, h('div', { class: 'who' }, h('b', null, S.me.name), h('span', null, `Signed in as ${S.me.role}`)),
      S.me.role === 'admin' ? h('a', { href: '#/settings', onclick: () => { menu.remove(); menu = null; } }, 'Settings and theme') : null,
      h('a', { href: '#', onclick: async e => { e.preventDefault(); await POST('/ui-api/logout'); location.hash = ''; location.reload(); } }, 'Sign out'));
    wrap.appendChild(menu);
    setTimeout(() => document.addEventListener('click', close), 0);
  } }, (S.me.name || '?').trim().charAt(0).toUpperCase());
  const wrap = h('div', { class: 'user' }, btn);
  return wrap;
}

let jobPop = null, lastActive = [];
function toggleJobPop() {
  if (jobPop) { jobPop.remove(); jobPop = null; return; }
  jobPop = h('div', { class: 'jobpop' });
  fillJobPop();
  document.body.appendChild(jobPop);
}
function fillJobPop() {
  if (!jobPop) return;
  mount(jobPop, lastActive.length ? lastActive.map(j => h('div', { class: 'jp' },
    h('div', { class: 'row' }, badge(j.status), h('a', { href: '#/jobs/' + j.id, onclick: () => toggleJobPop() }, `#${j.id} ${j.title || j.type}`)),
    progressBar(j), h('div', { class: 'tiny muted' }, jobProgressText(j)))) : h('div', { class: 'muted', style: { padding: '6px' } }, 'No active jobs.'),
    h('div', { class: 'jp' }, h('a', { href: '#/jobs', onclick: () => toggleJobPop() }, 'Open Job Center →')));
}
async function pollJobs() {
  clearTimeout(S.poll);
  try {
    const r = await GET('/ui-api/jobs/active', { noRedirect: true });
    lastActive = r.active;
    const running = r.active.filter(j => j.status === 'running' || j.status === 'cancelling').length;
    const queued = r.active.filter(j => j.status === 'queued').length;
    jobIndEl.classList.toggle('busy', running > 0);
    jobIndEl.querySelector('.jt').textContent = running || queued ? `${running} running · ${queued} queued` : 'No active jobs';
    fillJobPop();
    r.recently_finished.forEach(j => { if (!S.seenFinished?.has(j.id)) { (S.seenFinished ??= new Set()).add(j.id); if (S.firstPollDone) toast(`Job #${j.id} ${j.status}: ${j.title || j.type}`, j.status === 'failed'); } });
    S.firstPollDone = true;
    S.poll = setTimeout(pollJobs, running || queued ? 2500 : 8000);
  } catch (e) { S.poll = setTimeout(pollJobs, 10000); }
}
function progressBar(j) {
  if (j.status === 'running' || j.status === 'cancelling') {
    return j.percent != null ? h('div', { class: 'prog', title: j.percent + '%' }, h('i', { style: { width: j.percent + '%' } })) : h('div', { class: 'prog ind' }, h('i'));
  }
  if (j.status === 'succeeded') return h('div', { class: 'prog' }, h('i', { style: { width: '100%' } }));
  return null;
}
function jobProgressText(j) {
  const p = j.progress || {};
  const parts = [];
  if (p.phase) parts.push(p.phase);
  if (p.rows != null) parts.push(`${fmt.n(p.rows)} rows` + (p.total_rows ? ` / ${fmt.n(p.total_rows)}` : ''));
  if (p.bytes != null && p.total_bytes) parts.push(`${fmt.bytes(p.bytes)} / ${fmt.bytes(p.total_bytes)}`);
  if (p.rate_mb_s && j.status === 'running') parts.push(`${p.rate_mb_s} MB/s`);
  if (p.eta_seconds && j.status === 'running') parts.push(`about ${fmt.dur(p.eta_seconds)} left`);
  if (p.rejected) parts.push(`${fmt.n(p.rejected)} rejected`);
  if (p.files_total) parts.push(`file ${Math.min(p.files_total, (p.files_done || 0) + (j.status === 'running' ? 1 : 0))}/${p.files_total}`);
  if (j.percent != null && j.status === 'running') parts.push(j.percent + '%');
  if (j.elapsed_seconds != null) parts.push(fmt.dur(j.elapsed_seconds));
  if (j.status === 'queued') parts.push('waiting for a worker slot');
  return parts.join(' · ');
}

const routes = [];
const route = (re, fn) => routes.push([re, fn]);
let currentCleanup = null;
function router() {
  if (!S.me) return;
  if (jobPop) { jobPop.remove(); jobPop = null; }
  const hash = location.hash.replace(/^#/, '') || '/overview';
  const [path, query] = hash.split('?');
  const params = Object.fromEntries(new URLSearchParams(query || ''));
  document.querySelectorAll('.hdr nav a, .tabbar [data-k]').forEach(a => a.classList.toggle('on', path.startsWith('/' + a.dataset.k) || (a.dataset.k === 'databases' && path.startsWith('/db/'))
    || (a.dataset.k === 'more' && MORE.some(k => path.startsWith('/' + k)))));
  // on phones the menu scrolls sideways: keep the current page's tab in view
  const on = document.querySelector('.hdr nav a.on'); if (on && on.parentElement.scrollWidth > on.parentElement.clientWidth) on.scrollIntoView({ block: 'nearest', inline: 'center' });
  if (currentCleanup) { try { currentCleanup(); } catch (e) {} currentCleanup = null; }
  for (const [re, fn] of routes) {
    const m = path.match(re);
    if (m) { const page = h('div', { class: 'page' }); mount(mainEl, page); const r = fn(page, m.slice(1).map(x => x == null ? x : decodeURIComponent(x)), params); if (typeof r === 'function') currentCleanup = r; window.scrollTo(0, 0); return; }
  }
  mount(mainEl, h('div', { class: 'page' }, h('div', { class: 'empty' }, 'Page not found')));
}
window.addEventListener('hashchange', router);
const go = hash => { location.hash = hash; };
function pageHead(title, sub, ...actions) { return h('div', { class: 'pagehead' }, h('div', null, h('h1', null, title), sub ? h('div', { class: 'sub' }, sub) : null), h('div', { class: 'sp' }), ...actions); }

// ---------------------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------------------
const LICON = {
  user: '<circle cx="12" cy="8" r="4"/><path d="M4.5 20c1.2-3.6 4-5.5 7.5-5.5s6.3 1.9 7.5 5.5"/>',
  lock: '<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8.5 10.5V7.5a3.5 3.5 0 0 1 7 0v3"/>',
  eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="3"/>',
  shield: '<path d="M12 3 4.5 6v5.5c0 4.5 3.2 8 7.5 9.5 4.3-1.5 7.5-5 7.5-9.5V6Z"/><path d="m9 12 2.2 2.2L15.5 10"/>',
};
const svgIcon = paths => { const w = document.createElement('span'); w.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`; return w.firstChild; };
const iwrap = (paths, input, after) => h('div', { class: 'iwrap' }, svgIcon(paths), input, after || null);
function renderLogin(msg) {
  clearTimeout(S.poll);
  const u = h('input', { autocomplete: 'username', required: true }), p = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  const err = h('div');
  const form = h('form', { class: 'card login form', onsubmit: async e => {
    e.preventDefault();
    try { const r = await POST('/ui-api/login', { username: u.value, password: p.value }); S.me = r.user; S.csrf = r.csrf; S.defaultCountry = r.default_phone_country; renderShell(); router(); }
    catch (ex) { mount(err, h('div', { class: 'alert err' }, ex.message)); }
  } }, h('h1', null, 'Welcome back'), h('div', { class: 'muted' }, 'Sign in with the account your administrator gave you.'), err, msg ? h('div', { class: 'alert info' }, msg) : null,
    field('Username', iwrap(LICON.user, u)),
    field('Password', iwrap(LICON.lock, p, h('button', { type: 'button', class: 'eye', 'aria-label': 'Show password', onclick: e => {
      e.preventDefault(); const show = p.type === 'password'; p.type = show ? 'text' : 'password';
      e.currentTarget.setAttribute('aria-label', show ? 'Hide password' : 'Show password'); e.currentTarget.classList.toggle('on', show); p.focus(); } }, svgIcon(LICON.eye)))),
    h('button', { class: 'primary', type: 'submit' }, 'Sign in'));
  mount(document.getElementById('app'), h('div', { class: 'loginwrap' },
    h('div', { class: 'loginart' }, h('div', { class: 'brand' }, h('i'), 'Data Catalog'),
      h('h2', null, 'Every record, one lookup away.'),
      h('p', null, 'Browse your imported databases, build dashboards and find any mobile number or email across all of them.')),
    h('div', { class: 'loginform' }, form, h('div', { class: 'loginfoot' }, svgIcon(LICON.shield), 'Private network · access is logged'))));
  u.focus();
}

window.DC = { h, s, sel, field, mount, clear, api, GET, POST, PUT, PATCH, DEL, qs, fmt, badge, kindBadge, toast, fail, errBox, drawer, barChart, lineChart,
  route, go, pageHead, progressBar, jobProgressText, S, BASE };

async function boot() {
  try { const r = await GET('/ui-api/me', { noRedirect: true }); S.me = r.user; S.csrf = r.csrf; S.defaultCountry = r.default_phone_country; renderShell(); }
  catch (e) { renderLogin(); return; }
  router();
}
window.addEventListener('DOMContentLoaded', () => setTimeout(boot, 0));
})();
