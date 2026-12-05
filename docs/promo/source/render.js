// Renders promo.html (or FILE) frame by frame in headful Chromium. Never headless: on a machine without a desktop, run under xvfb-run.
const { chromium } = require('playwright');
const path = require('path'), fs = require('fs');
(async () => {
  const [mode, a, b, c] = process.argv.slice(2);
  const browser = await chromium.launch({ headless: false, args: ['--force-device-scale-factor=1', '--hide-scrollbars'] });
  const page = await browser.newPage({ viewport: { width: +(process.env.W||1920), height: +(process.env.H||1080) } });
  page.on('pageerror', e => console.error('PAGEERR', e.message));
  await page.goto('file://' + path.join(__dirname, (process.env.FILE||(process.env.FILE||(process.env.FILE||(process.env.FILE||'promo.html'))))));
  await page.evaluate(() => document.fonts.load('700 20px "Space Grotesk"').then(() => document.fonts.load('400 20px Inter')));
  if (mode === 'stills') {
    fs.mkdirSync('stills', { recursive: true });
    for (const t of a.split(',').map(Number)) { await page.evaluate(t => render(t), t); await page.screenshot({ path: `stills/${process.env.P||''}t${t.toFixed(1)}.jpg`, type: 'jpeg', quality: 80 }); }
  } else {
    const out = c; fs.mkdirSync(out, { recursive: true });
    for (let f = +a; f < +b; f++) { await page.evaluate(t => render(t), f / 30); await page.screenshot({ path: `${out}/${String(f).padStart(5, '0')}.jpg`, type: 'jpeg', quality: 93 }); }
  }
  await browser.close();
})();
