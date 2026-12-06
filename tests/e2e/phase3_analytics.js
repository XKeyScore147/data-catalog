// Phase 3 acceptance: dashboards (filters, drill-down), records (paging, filters, drawer), data quality, exports.
//   node tests/e2e/phase3_analytics.js [database_id]
const { open, shot, BASE } = require('./lib');
const fs = require('fs');
const t = () => Date.now();
(async () => {
  const dbid = process.argv[2] || 'db_retail_split';
  const { browser, page } = await open();
  const go = h => page.goto(BASE + '/#' + h);
  const timed = async (label, fn) => { const s = t(); await fn(); console.log(`${label}: ${t() - s} ms`); };

  // --- Dashboards: every widget loads independently, then apply a dashboard filter
  await timed('dashboard first paint (all widgets)', async () => {
    await go(`/db/${dbid}/dashboards`);
    await page.waitForSelector('.widget');
    await page.waitForFunction(() => document.querySelectorAll('.widget .wm span').length > 0 && ![...document.querySelectorAll('.widget .wb')].some(b => b.innerText.includes('Loading')), null, { timeout: 30000 });
  });
  console.log('widgets:', await page.locator('.widget h3').allInnerTexts());
  await shot(page, 'p3-dashboard');
  await page.click('.filters button:has-text("+ Filter")');
  const chip = page.locator('.filters .fchip').last();
  await chip.locator('select').first().selectOption('city');
  await chip.locator('select').nth(1).selectOption('eq');
  await chip.locator('input').first().fill('Chennai');
  await chip.locator('input').first().dispatchEvent('change');
  await timed('dashboard filter city=Chennai applied', async () => {
    await page.click('.filters button:has-text("Apply")');
    await page.waitForFunction(() => ![...document.querySelectorAll('.widget .wb')].some(b => b.innerText.includes('Loading')), null, { timeout: 30000 });
  });
  console.log('KPIs after filter:', await page.locator('.widget .kpi').allInnerTexts());
  await shot(page, 'p3-dashboard-filtered');

  // drill-down: click the first bar in a bar chart → Records tab with the filters applied
  const bar = page.locator('.widget svg rect.bar, .widget svg path.bar').first();
  if (await bar.count()) {
    await bar.click();
    await page.waitForSelector('.pager');
    console.log('drill-down landed on:', page.url().split('#')[1], '|', (await page.locator('.pager').innerText()).replace(/\n/g, ' '));
    await shot(page, 'p3-drilldown');
  } else console.log('no bar element found for drill-down');

  // --- Records: paging, filters, record drawer
  await go('/overview'); await page.waitForTimeout(300);
  await go(`/db/${dbid}/records/1`);
  await page.waitForSelector('.pager:has-text("matching")');
  const pg = async () => (await page.locator('.pager').innerText()).replace(/\n(25|50|100|250|500)/g, '').replace(/\n/g, ' ');
  console.log('records page 1:', await pg());
  await timed('records page 2', async () => {
    const first = await page.locator('table.tbl tbody tr td.mono').first().innerText();
    await page.click('.pager button:has-text("Next")');
    await page.waitForFunction(f => document.querySelector('table.tbl tbody tr td.mono')?.innerText !== f, first);
  });
  await page.click('.filters button:has-text("+ Filter")');
  const rc = page.locator('.filters .fchip').last();
  await rc.locator('select').first().selectOption('city');
  await rc.locator('select').nth(1).selectOption('eq');
  await rc.locator('input').first().fill('Pune');
  await rc.locator('input').first().dispatchEvent('change');
  await timed('records filter city=Pune', async () => {
    await page.click('.filters button:has-text("Apply")');
    await page.waitForFunction(() => document.querySelector('.pager')?.innerText.includes('Page 1 '));
  });
  console.log('filtered:', await pg());
  await page.locator('table.tbl tbody tr').first().click();
  await page.waitForSelector('.drawer .kv');
  await shot(page, 'p3-record-drawer');
  await page.keyboard.press('Escape');
  await page.locator('.drawer button:has-text("✕"), .drawer .x').first().click().catch(() => {});

  // --- Export filtered results as CSV, then XLSX and Parquet (full table)
  const exportsBefore = await page.request.get(`${BASE}/ui-api/databases/${dbid}/exports`).then(r => r.json()).then(j => Math.max(0, ...(j.exports || []).map(e => e.id)));
  const exportOnce = async (scopeLabel, fmt) => {
    await page.click('button:has-text("Export…")');
    await page.click(`.drawer .seg button:has-text("${scopeLabel}")`);
    await page.click(`.drawer .seg button:has-text("${fmt}")`);
    console.log(`export ${fmt} summary:`, (await page.locator('.drawer .alert.info').innerText()).replace(/\n/g, ' | '));
    await page.click('.drawer button:has-text("Queue export")');
    const msg = await page.locator('.toast').last().innerText();
    console.log(' ', msg);
  };
  await exportOnce('Filtered results', 'CSV');
  await exportOnce('Full table', 'XLSX');
  await exportOnce('Full table', 'PARQUET');
  // PDF from the dashboard
  await go(`/db/${dbid}/dashboards`);
  await page.waitForSelector('.widget');
  await page.click('button:has-text("Export PDF")');
  console.log(' ', await page.locator('.toast').last().innerText());

  // --- Exports tab: wait until the four exports queued above succeed, then download each
  const s0 = t();
  let mine = [];
  for (;;) {
    const j = await page.request.get(`${BASE}/ui-api/databases/${dbid}/exports`).then(r => r.json());
    mine = (j.exports || []).filter(e => e.id > exportsBefore);
    if ((mine.length >= 4 && mine.every(e => ['succeeded', 'failed'].includes(e.status))) || t() - s0 > 120000) break;
    await page.waitForTimeout(500);
  }
  console.log(`4 exports finished ${t() - s0} ms after the last was queued`);
  await go(`/db/${dbid}/exports`);
  await page.waitForSelector('table.tbl');
  await shot(page, 'p3-exports');
  for (const e of mine) {
    console.log('export:', e.id, e.format, e.scope, e.status, e.row_count, 'rows', e.size_bytes, 'bytes');
    if (e.status !== 'succeeded') continue;
    const res = await page.request.get(`${BASE}/ui-api/exports/${e.id}/download`);
    const body = await res.body();
    console.log('  download', res.status(), res.headers()['content-type'], body.length, 'bytes', (res.headers()['content-disposition'] || '').replace(/.*filename=/, ''));
  }

  // --- Data quality
  await go(`/db/${dbid}/quality`);
  await page.waitForSelector('.card');
  await page.waitForTimeout(800);
  await shot(page, 'p3-quality');
  console.log('quality tab text (head):', (await page.locator('main, .main, body').first().innerText()).slice(0, 400).replace(/\n+/g, ' | '));
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
