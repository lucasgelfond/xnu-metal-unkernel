// The 4-CPU desktop through the page's own buttons, in real Chrome (headed), the way a user does it:
//   save:   open the page, choose the disk, Full boot, Boot, wait for the Dock, open TextEdit, press "Save desktop for next visit", close Chrome
//   resume: reopen (same profile), choose the same disk, press "Resume desktop", then type into the console and open a document into TextEdit
//   node snapshot-ui-desk.ts save|resume --base http://127.0.0.1:8098/ --profile DIR --img IMG --out DIR [--q 'cpus=4&cache=0']
import { createRequire } from 'node:module';
import fs from 'node:fs'; import path from 'node:path'; import { execFileSync } from 'node:child_process';
const { chromium } = createRequire(process.env.HOME + '/Projects/xnu-wasm/tests/browser/package.json')('@playwright/test');
declare const xnu: any;
const a = process.argv.slice(2), phase = a[0], o = (n: string, d?: any) => { const i = a.indexOf('--' + n); return i < 0 ? d : a[i + 1]; };
const out = o('out'); fs.mkdirSync(out, { recursive: true });
const log = (m) => console.error(`[${new Date().toTimeString().slice(0, 8)}] ${m}`);
const sec = (t) => +((Date.now() - t) / 1000).toFixed(2);
const differ = (f, g) => +execFileSync('python3', ['-I', '-c', `from PIL import Image
a=Image.open("${f}").convert("L").resize((160,120));b=Image.open("${g}").convert("L").resize((160,120))
print(sum(1 for x,y in zip(a.getdata(),b.getdata()) if abs(x-y)>24)/19200)`], { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
const ctx = await chromium.launchPersistentContext(o('profile'), { channel: 'chrome', headless: false, viewport: { width: 1100, height: 900 }, args: ['--enable-unsafe-webgpu', '--enable-gpu'] });
const page = ctx.pages()[0] ?? await ctx.newPage(); const R: Record<string, any> = { phase };
page.on('pageerror', (e) => log('pageerror ' + e.message));
const shot = async (n) => { const f = path.join(out, n + '.png'); await page.screenshot({ path: f }).catch(() => {}); return f; };
const waitOut = (re, ms) => page.waitForFunction((s) => new RegExp(s).test(window.xnu?.output || '') || window.xnu?.state === 'error', re.source, { timeout: ms, polling: 250 });
const type = (t) => page.evaluate((t) => xnu.type(t), t);
try {
  await page.goto(o('base') + '?gpu=1&XNU_TIMEOUT=0&' + o('q', 'cpus=4&cache=0'));
  await page.setInputFiles('#pick', o('img'));
  if (phase === 'save') {
    await page.click('role=radio[name=/Full boot/]');
    const t0 = Date.now(); await page.click('.actions > button.btn');
    await waitOut(/console shell \(pid \d+\)\s*[^]*xnu-wasm# /, 2400000); R.prompt = sec(t0);
    await type('set +H; n=0; while [ $n -lt 1500 ]; do n=$((n+1)); pgrep -x Dock >/dev/null && pgrep -x Finder >/dev/null && break; sleep 1; done; echo gi-dock-$((40+2))\n');
    await waitOut(/gi-dock-42/, 2400000); R.dock = sec(t0); log(`dock ${R.dock}`);
    await page.waitForTimeout(60000);
    await type('launchctl asuser 501 /usr/bin/open -a TextEdit; echo OPEN-$((40+1))\n'); await waitOut(/OPEN-41/, 300000);
    await page.waitForTimeout(40000); await shot('before-save');
    await page.waitForSelector('#save', { timeout: 10000 });
    const t1 = Date.now(); await page.click('#save');
    await page.waitForSelector('#savenote', { timeout: 300000 }); R.saveClickToNote = sec(t1);
    R.saveNote = await page.textContent('#savenote'); R.snapshot = await page.evaluate(() => xnu.snapshot); log(R.saveNote);
    await shot('saved');
    const resave = +o('resave', 0);
    if (resave > 0) {
      await page.waitForTimeout(resave * 1000);
      const t2 = Date.now(); await page.click('#save');
      await page.waitForSelector('#savenote', { timeout: 300000 }); R.resaveClickToNote = sec(t2);
      R.resaveNote = await page.textContent('#savenote'); R.resave = await page.evaluate(() => xnu.snapshot); log('resave: ' + R.resaveNote);
    }
  } else {
    await page.waitForSelector('#resume', { timeout: 20000 }); R.resumeButton = (await page.textContent('#resume')).replace(/\s+/g, ' ').trim();
    const t = Date.now(); await page.click('#resume');
    await page.waitForFunction(() => window.xnu?.resume || window.xnu?.state === 'error', null, { timeout: 300000, polling: 100 });
    R.resume = await page.evaluate(() => window.xnu.resume); R.resumeMsgS = sec(t);
    while (sec(t) < 120 && !(await page.evaluate(() => window.xnu.gpuFrames))) await page.waitForTimeout(100);
    R.firstGpuFrameS = sec(t); await shot('resumed');
    R.snapLines = (await page.evaluate(() => xnu.output)).match(/\[snapshot\][^\n]*/g);
    await page.waitForTimeout(20000); const ref = await shot('ref');
    await type('echo UI-$((40+2)); date; echo hi > /tmp/a.txt; echo END-$((40+3))\n'); await waitOut(/END-43/, 120000);
    R.consoleEcho = await page.evaluate(() => /UI-42/.test(xnu.output.slice(-3000)));
    const t2 = Date.now(); await type('launchctl asuser 501 /usr/bin/open -a TextEdit /tmp/a.txt\n');
    let seen = null, i = 0;
    while (sec(t2) < 200 && seen === null) { if (differ(await shot('doc-' + i++), ref) > 0.02) seen = sec(t2); await page.waitForTimeout(250); }
    R.docWindowS = seen; await page.waitForTimeout(3000); await shot('doc-final');
    R.crashes = (await page.evaluate(() => xnu.output)).match(/crash: pid \d+ \(\w+/g) || [];
  }
} catch (e) { R.error = e.message.split('\n')[0]; await shot('error'); log('ERROR ' + R.error); }
fs.writeFileSync(path.join(out, `output-${phase}.txt`), await page.evaluate(() => window.xnu?.output || '').catch(() => ''));
console.log(JSON.stringify(R)); await ctx.close();
