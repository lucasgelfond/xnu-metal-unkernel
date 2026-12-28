// App launch vs guest VSync rate in installed Chrome (headed, GPU, picked file, multi-user, 4 GiB, 1 CPU): one boot per run.
// Added 12-03 (launch-profile agent): ?cpus=4&cache=0, kills Safari/TextEdit after Dock, --prefs readback via launchctl asuser (the guest has no sudo), --hidden 1 hidden-app step.
//   node vsync-launch-bench.ts --base http://127.0.0.1:8092/ --profile DIR --out DIR --img IMG --hz 30 [--settle 60]
// Dock+Finder seen -> settle -> `open -a TextEdit` -> window seen -> kill TextEdit -> open again -> window seen.
// "Window seen" = screenshots every 1.5 s; the fraction of near-white pixels in the middle of the page jumps (TextEdit's white
// document/open panel); the screenshots stay in --out to check by eye. Timed runs: take work/.timing-lock.
import { chromium } from '@playwright/test';
import fs from 'node:fs'; import path from 'node:path'; import { execFileSync } from 'node:child_process';
declare const xnu: any;
const a = process.argv.slice(2), o = (n: string, d?: any) => { const i = a.indexOf('--' + n); return i < 0 ? d : a[i + 1]; };
const base = o('base'), img = o('img'), out = o('out'), hz = o('hz'), settle = +o('settle', 60), profile = o('profile'), prefs = o('prefs', '0') === '1';   // --prefs 1: Reduce Motion + Reduce Transparency for user xnu, written at the console prompt
fs.mkdirSync(out, { recursive: true });
const log = (m) => console.error(`[${new Date().toTimeString().slice(0, 8)}] ${m}`);
const sec = (t0) => +((Date.now() - t0) / 1000).toFixed(1);
const white = (f) => +execFileSync('python3', ['-I', '-c', `from PIL import Image
im=Image.open("${f}").convert("L");w,h=im.size;c=im.crop((w//5,h//5,w*4//5,h*4//5)).resize((160,120));d=list(c.getdata());print(sum(1 for p in d if p>=240)/len(d))`]).toString();
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: false, viewport: { width: 1100, height: 900 }, args: ['--enable-unsafe-webgpu', '--enable-gpu'] });
const page = ctx.pages()[0] ?? await ctx.newPage();
const R: Record<string, any> = { hz, marks: {} }, outp = () => page.evaluate(() => window.xnu?.output || '');
const waitOut = (re, ms) => page.waitForFunction((s) => new RegExp(s).test(window.xnu?.output || '') || window.xnu?.state === 'error', re.source, { timeout: ms, polling: 500 });
const bootargs = '-disable_aslr' + (hz && hz !== '60' ? ` wasm_vsync_hz=${hz}` : hz === '60' ? ' wasm_vsync_hz=60' : '');
await page.goto(base + `?multiuser=1&gpu=1&fps=1&w32=0&cache=0&cpus=4&XNU_DRAM_MIB=4096&XNU_BOOTARGS=${encodeURIComponent(bootargs)}&XNU_TIMEOUT=0&XNU_STATS_MS=30000`);
const t0 = Date.now(); await page.setInputFiles('#file', img);
const shot = async (n) => { const f = path.join(out, n + '.png'); await page.screenshot({ path: f }).catch(() => {}); return f; };
try {
  await waitOut(/xnu-wasm# /, 2400000); R.prompt = sec(t0); log(`prompt ${R.prompt}`);
  if (prefs) {
    const P = '/Users/xnu/Library/Preferences/com.apple.universalaccess';
    await page.evaluate((P) => xnu.type(`defaults write ${P} reduceMotion -bool true; defaults write ${P} reduceTransparency -bool true; chown 501:20 ${P}.plist; defaults read ${P}; echo UA-RM=$(launchctl asuser 501 /usr/bin/defaults read com.apple.universalaccess reduceMotion) UA-RT=$(launchctl asuser 501 /usr/bin/defaults read com.apple.universalaccess reduceTransparency); echo PREFS-$((40+3))\n`), P);
    await waitOut(/PREFS-43/, 120000); log('prefs written'); R.prefsRead = ((await outp()).match(/UA-RM=\S* UA-RT=\S*/g) || []).slice(-1)[0];
  }
  await page.evaluate(() => xnu.type('set +H; n=0; while [ $n -lt 1500 ]; do n=$((n+1)); pgrep -x Dock >/dev/null && pgrep -x Finder >/dev/null && break; sleep 1; done; echo gi-dock-$((40+2))\n'));
  await waitOut(/gi-dock-42/, 2400000); R.dock = sec(t0); await shot('dock'); log(`dock ${R.dock}`);
  await page.evaluate(() => xnu.type('pkill -x Safari; pkill -x TextEdit; sleep 5; pkill -9 -x Safari; echo KS-$((40+4))\n')); await waitOut(/KS-44/, 120000);
  await page.waitForTimeout(settle * 1000); await shot('settled');
  const base0 = white(path.join(out, 'settled.png')); R.baseWhite = base0;
  for (const round of [1, 2]) {
    const t = Date.now(), m = (await outp()).length; let seen = null, n = 0;
    await page.evaluate(() => xnu.type('launchctl asuser 501 /usr/bin/open -a TextEdit; echo OPEN-$((40+1))\n'));
    while (sec(t) < 400 && seen === null) {
      const f = await shot(`te${round}-${String(n++).padStart(3, '0')}`), w = white(f);
      if (w > base0 + 0.12) seen = sec(t);
      if (R['open' + round] === undefined && /OPEN-41/.test((await outp()).slice(m))) R['open' + round] = sec(t);
      await page.waitForTimeout(1200);
    }
    R['window' + round] = seen; log(`round ${round}: window ${seen}, open returned ${R['open' + round]}`);
    await shot(`te${round}-seen`); await page.waitForTimeout(4000); await shot(`te${round}-after`);
    if (round === 1) {
      await page.evaluate(() => xnu.type('pkill -x TextEdit; sleep 5; echo KILLED-$((40+2))\n')); await waitOut(/KILLED-42/, 300000);
      await page.waitForTimeout(20000); await shot('after-quit');
    }
  }
  if (o('hidden','0') === '1') {
    await page.click('canvas').catch(() => {}); await page.keyboard.press('Meta+KeyH');   // guest Cmd-H via the page's HID path (untested; osascript cannot run in the guest)
    await page.waitForTimeout(30000); await shot('hidden'); const hw = white(path.join(out, 'hidden.png')); R.hiddenWhite = hw;
    const t = Date.now(), m = (await outp()).length; let seen = null, n = 0;
    await page.evaluate(() => xnu.type('launchctl asuser 501 /usr/bin/open -a TextEdit; echo OPEN-$((40+6))\n'));
    while (sec(t) < 300 && seen === null) { const f = await shot(`hid-${String(n++).padStart(3, '0')}`), w = white(f); if (w > hw + 0.12) seen = sec(t); await page.waitForTimeout(500); }
    R.hiddenOpenWindow = seen; log(`hidden open: window ${seen}`); await shot('hid-seen');
  }
  R.ds = await page.evaluate(() => window.xnu.diskStats()).catch(() => null);
  R.crashes = ((await outp()).match(/crash: pid \d+ \(\w+/g) || []);
  await page.evaluate(() => xnu.type('sync; shutdown -h now\n'));
  await page.waitForFunction(() => ['done', 'error'].includes(window.xnu?.state), null, { timeout: 300000, polling: 1000 }).catch(() => {});
} catch (e) { R.error = e.message.split('\n')[0]; await shot('error'); }
fs.writeFileSync(path.join(out, 'output.txt'), await outp().catch(() => ''));
fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(R, null, 1));
console.log(JSON.stringify(R));
await ctx.close();
