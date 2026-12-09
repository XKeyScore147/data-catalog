// Settings acceptance: theme presets + custom colours, WhatsApp settings + test send, and deleting a database.
//   WA_MOCK=1 expects a mock Graph API (recipients ending 0000 are rejected by it).
//   node tests/e2e/settings_theme_delete.js "<database name to delete>"
const { open, shot, BASE } = require('./lib');
(async () => {
  const delName = process.argv[2];
  const { browser, page } = await open(undefined, process.env.ADMIN_PASS);
  page.on('dialog', d => d.accept());
  const root = page.url().split('#')[0];
  const settings = async () => { await page.goto(root + '#/settings'); await page.waitForSelector('.themecard'); };

  // themes: save each preset, screenshot the overview
  for (const t of ['ocean', 'candy', 'fresh', 'sunrise']) {
    await settings();
    await page.click(`.themecard[data-sw=${t}]`);
    await page.click('text=Save theme'); await page.waitForSelector('.toast');
    await page.goto(root + '#/overview'); await page.reload(); await page.waitForSelector('.lookup');
    const th = await page.evaluate(() => document.body.dataset.theme);
    console.log('theme after reload:', th, th === t ? 'OK' : 'MISMATCH');
    await page.waitForTimeout(400); await shot(page, 'theme-' + t);
  }
  // custom colours on top of Sunrise
  await settings();
  await page.locator('.colors input[aria-label="Menu bar"]').fill('#0f766e');
  await page.locator('.colors input[aria-label="Search button"]').fill('#111827');
  await page.click('text=Save theme'); await page.waitForSelector('.toast');
  await page.reload(); await page.waitForSelector('.themecard');
  console.log('custom body style:', await page.evaluate(() => document.body.getAttribute('style')));
  await shot(page, 'settings-theme-custom');

  // WhatsApp: test before configuring -> clear error
  const r0 = await page.evaluate(b => fetch(b + '/ui-api/settings/whatsapp/test', { method: 'POST', headers: { 'X-Requested-With': 'fetch', 'X-CSRF-Token': window.DC?.S?.csrf || '' } }).then(r => r.json()), BASE.replace(/^https?:\/\/[^/]+/, ''));
  console.log('test with no config:', JSON.stringify(r0).slice(0, 200));
  const wa = page.locator('.card', { hasText: 'WhatsApp notifications' });
  await wa.locator('input[placeholder^="e.g. 1065"]').fill('106540352242922');
  await wa.locator('input[type=password]').fill('EAAGtesttokenvalue1234567890');
  await wa.locator('input[placeholder="e.g. import_finished"]').fill('import_finished');
  await wa.locator('textarea').fill('+919876543210\n+919800000000');
  await wa.locator('label.row', { hasText: 'Send notifications' }).locator('input').check();
  await wa.locator('text=Save and send a test message').click();
  await page.waitForSelector('.waresult .alert', { timeout: 60000 });
  console.log('test results:', (await page.locator('.waresult').innerText()).replace(/\n/g, ' | '));
  await wa.scrollIntoViewIfNeeded(); await shot(page, 'settings-whatsapp');
  const s = await page.evaluate(() => fetch(location.pathname + 'ui-api/settings').then(r => r.json()));
  console.log('token returned to browser?', JSON.stringify(s.settings.whatsapp).includes('EAAG') || 'token_enc' in s.settings.whatsapp ? 'YES (BAD)' : 'no', 'token_set=', s.settings.whatsapp.token_set);

  // delete a database
  if (delName) {
    await page.goto(root + '#/databases'); await page.waitForSelector('text=' + delName);
    await page.click('text=' + delName); await page.waitForSelector('text=Edit');
    await page.click('button:has-text("Edit")'); await page.click('text=Delete database…');
    const btn = page.locator('button:has-text("Delete permanently")');
    console.log('delete enabled before typing:', await btn.isEnabled());
    await page.fill('input[aria-label="Database name"]', delName);
    await shot(page, 'delete-confirm');
    await btn.click(); await page.waitForSelector('.toast');
    console.log('toast:', await page.locator('.toast').first().innerText(), '| url:', page.url().split('#')[1]);
  }
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
