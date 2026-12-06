// Phase 2 acceptance: import a folder of 50 split CSVs through the wizard into one catalog database.
//   node tests/e2e/import_split_csv.js [folder] [db name]
const { open, shot } = require('./lib');
(async () => {
  const folder = process.argv[2] || '/data/incoming/sample/retail_split';
  const dbName = process.argv[3] || 'Retail Split';
  const { browser, page } = await open();
  await page.goto(page.url().split('#')[0] + '#/imports?path=' + encodeURIComponent(folder));
  await page.waitForSelector('.fileList .fi');
  await page.click('text=Select all files here');
  const n = await page.locator('.fileList input[type=checkbox]:checked').count();
  console.log('selected files:', n);
  await shot(page, (process.env.SHOT_PREFIX || '') + 'wizard-1-source');
  await page.click('button.primary:has-text("Next")');
  await page.fill('label.f:has-text("Database name") input', dbName);
  await page.fill('label.f:has-text("Tags") input', 'retail, sample');
  await page.click('button.primary:has-text("Next")');
  await page.waitForSelector('.group');
  const groups = await page.locator('.group .gh input').evaluateAll(els => els.map(e => e.value));
  console.log('suggested groups:', groups);
  for (const btn of await page.locator('button:has-text("Validate all files")').all()) await btn.click();
  await page.waitForFunction(() => !document.body.innerText.includes('Checking headers') && document.querySelectorAll('.alert.ok, .alert.warn b').length >= document.querySelectorAll('.group').length, null, { timeout: 60000 });
  await shot(page, (process.env.SHOT_PREFIX || '') + 'wizard-3-map');
  // customers_017.csv uses "Phone Number" instead of "Mobile": map it explicitly
  const mism = page.locator('.card:has(b.mono:has-text("customers_017.csv"))');
  if (await mism.count()) {
    console.log('mismatch detected for customers_017.csv');
    await mism.locator('select').selectOption('Mobile');
    await mism.locator('button:has-text("Confirm mapping")').click();
  }
  await page.click('button.primary:has-text("Next")');
  await page.waitForTimeout(500);
  const toastTxt = await page.locator('.toast').allInnerTexts();
  if (toastTxt.length) console.log('toast:', toastTxt);
  await page.waitForSelector('text=Lookup as');
  await shot(page, (process.env.SHOT_PREFIX || '') + 'wizard-4-search');
  const lookups = await page.locator('.card').evaluateAll(cards => cards.flatMap(c => [...c.querySelectorAll('tbody tr')].filter(tr => tr.querySelector('select')?.value).map(tr => c.querySelector('h2').innerText + '.' + tr.cells[0].innerText + '→' + tr.querySelector('select').value)));
  console.log('search fields:', lookups);
  await page.click('button.primary:has-text("Next")');
  await page.click('button.primary:has-text("Start import")');
  await page.waitForSelector('text=Open in Job Center');
  const t0 = Date.now();
  await page.waitForSelector('.alert.ok:has-text("Imported")', { timeout: 300000 });
  console.log('import finished in UI after', (Date.now() - t0) / 1000, 's');
  console.log(await page.locator('.alert.ok').innerText());
  await shot(page, (process.env.SHOT_PREFIX || '') + 'wizard-6-done');
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
