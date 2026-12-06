// Shared helpers for the browser acceptance tests (Playwright, preinstalled chromium).
const { chromium } = require('playwright');
const BASE = process.env.BASE_URL || 'http://localhost/data-catalog';
async function open(user = process.env.ADMIN_USER || 'admin', pass = process.env.ADMIN_PASS || 'admin12345') {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', e => console.log('PAGE ERROR:', e.message));
  page.on('console', m => { if (m.type() === 'error') console.log('CONSOLE:', m.text()); });
  await page.goto(BASE + '/');
  await page.fill('input[autocomplete=username]', user);
  await page.fill('input[type=password]', pass);
  await page.click('button[type=submit]');
  await page.waitForSelector('.hdr');
  return { browser, page };
}
const shot = (page, name) => page.screenshot({ path: (process.env.SHOTS || '/tmp') + '/' + name + '.png', fullPage: false });
module.exports = { open, shot, BASE };
