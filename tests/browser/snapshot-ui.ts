// The page's Resume button (real Chrome, headed): after `snapshot-chrome.ts single save` has left a snapshot in PROFILE, open the page with no
// resume flag, choose the same file, see "Resume desktop", click it, check the saved shell state came back (VAR=hello42, /tmp/after.txt absent).
//   node snapshot-ui.ts --base http://127.0.0.1:8098/ --profile DIR --img IMG [--out DIR]
import { createRequire } from 'node:module';
const { chromium } = createRequire(process.env.HOME + '/Projects/xnu-wasm/tests/browser/package.json')('@playwright/test');
declare const xnu: any;
const a = process.argv.slice(2), o = (n: string, d?: any) => { const i = a.indexOf('--' + n); return i < 0 ? d : a[i + 1]; };
const ctx = await chromium.launchPersistentContext(o('profile'), { channel: 'chrome', headless: false, viewport: { width: 1100, height: 900 }, args: ['--enable-unsafe-webgpu', '--enable-gpu'] });
const page = ctx.pages()[0] ?? await ctx.newPage(); const R: Record<string, any> = {};
try {
  const hook = o('hook') === '1';   // --hook 1: the harness path (?resume=1 in the URL, the file set on #file) instead of the Resume button
  await page.goto(o('base') + '?' + o('q', 'XNU_TIMEOUT=0') + (hook ? '&resume=1' : ''));
  let t = Date.now();
  if (hook) await page.setInputFiles('#file', o('img'));
  else {
    await page.setInputFiles('#pick', o('img'));
    await page.waitForSelector('#resume', { timeout: 20000 }); R.resumeButton = (await page.textContent('#resume')).replace(/\s+/g, ' ').trim();
    t = Date.now(); await page.click('#resume');
  }
  await page.waitForFunction(() => window.xnu?.resume, null, { timeout: 120000, polling: 100 }); R.resume = await page.evaluate(() => window.xnu.resume); R.resumeS = (Date.now() - t) / 1000;
  await page.waitForFunction(() => /(?:root|xnu-wasm)# /.test(window.xnu.output), null, { timeout: 60000 });
  await page.waitForTimeout(3000);
  await page.evaluate(() => xnu.type('echo V=$VAR; ls /tmp/after.txt 2>&1; echo END-$((40+2))\n'));
  await page.waitForFunction(() => /END-42/.test(xnu.output), null, { timeout: 60000 });
  R.answer = await page.evaluate(() => xnu.output.slice(xnu.output.lastIndexOf('V=hello')).split('END-42')[0].replace(/\r/g, '').trim());
  R.ok = R.resume.ok && /V=hello42/.test(R.answer) && /No such file/.test(R.answer);
  // a different file name: no offer
} catch (e) { R.error = e.message.split('\n')[0]; R.tail = await page.evaluate(() => ({ n: xnu.output.length, tail: xnu.output.slice(-300), state: xnu.state })).catch(() => null); await page.screenshot({ path: (o('out', '.') + '/ui-error.png') }).catch(() => {}); }
console.log(JSON.stringify(R)); await ctx.close();
