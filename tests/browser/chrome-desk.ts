// A desktop boot in the installed Chrome as the owner does it: the image picked as a file (lazy, changes in an OPFS overlay,
// web/lazydisk.ts), so a second run on the same --profile boots warm. Times from the pick: console prompt, Dock and Finder
// running, /bin/date after settling; with --apps, TextEdit opened twice (quit between), screenshots every --every s into --out
// for seeing the window (a window counts only when seen in a screenshot).
//   node chrome-desk.ts --base http://127.0.0.1:8790/ [--img IMG | --q 'disk=/disks/NAME&...'] --q 'kernel=...&cpus=2' --profile DIR --out DIR [--apps] [--settle 180] [--shutdown]
import { chromium } from '@playwright/test';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
declare const xnu: any;
const a = process.argv.slice(2), o = (n: string, d?: any) => { const i = a.indexOf('--' + n); return i < 0 ? d : a[i + 1]; }, has = (n: string) => a.includes('--' + n);
const base = o('base', 'http://127.0.0.1:8790/'), img = o('img'), q = o('q', ''), out = o('out', '/tmp/desk'), every = +o('every', 5), settle = +o('settle', 180), win = +o('window', 300);
fs.mkdirSync(out, { recursive: true });
const ctx = await chromium.launchPersistentContext(o('profile'), { channel: 'chrome', headless: false, viewport: { width: 1100, height: 900 },
  args: ['--enable-unsafe-webgpu', '--enable-gpu'] });
const page = ctx.pages()[0] ?? await ctx.newPage();
const R: Record<string, any> = { q, load: os.loadavg().map((x) => +x.toFixed(2)), started: new Date().toISOString() };
const log = (m) => console.error(`[${new Date().toTimeString().slice(0, 8)}] ${m}`);
const sec = (t0) => +((Date.now() - t0) / 1000).toFixed(1);
const out_ = () => page.evaluate(() => window.xnu?.output || '');
const waitOut = (re, ms) => page.waitForFunction((s) => new RegExp(s).test(window.xnu?.output || '') || window.xnu?.state === 'error', re.source, { timeout: ms, polling: 500 });
const shot = (name) => page.screenshot({ path: path.join(out, name + '.png') }).catch(() => {});
await page.goto(base + '?multiuser=1&gpu=1&fps=1&w32=0&XNU_DRAM_MIB=4096&XNU_BOOTARGS=-disable_aslr&XNU_TIMEOUT=0&XNU_LOOP_WATCH=1&XNU_STATS_MS=30000' + (q ? '&' + q : ''));
// --img: picked as a file (the owner's way); without it, q names ?disk=URL (the live site's way) and the clock starts at the load
const t0 = Date.now();
if (img) await page.setInputFiles('#file', img);
try {
  await waitOut(/xnu-wasm# /, 1800000); R.prompt = sec(t0); log(`prompt ${R.prompt}`);
  // what the page chose: kernel build and CPUs from the plan, isolation, the host's cores
  R.plan = await page.evaluate(() => ({ build: xnu.compat?.plan?.build, cpus: xnu.compat?.plan?.cpus, kernel: xnu.compat?.plan?.kernelUrl, isolated: crossOriginIsolated, cores: navigator.hardwareConcurrency }));
  await page.evaluate(() => xnu.type('set +H; s0=$(date +%s); e() { echo "gi-t $(( $(date +%s) - s0 )) $*"; }; n=0; while [ $n -lt 1500 ]; do n=$((n+1)); pgrep -x Dock >/dev/null && pgrep -x Finder >/dev/null && break; sleep 1; done; e dock\n'));
  await waitOut(/gi-t \d+ dock/, 1800000); R.dock = sec(t0); log(`dock ${R.dock}`); await shot('dock');
  for (let i = 0; i < settle / 30; i++) { await page.waitForTimeout(30000); await shot(`settle-${(i + 1) * 30}`); }
  for (const k of [1, 2]) {
    const m = (await out_()).length, t = Date.now();
    await page.evaluate((k) => xnu.type(`/bin/date +DATE${k}-%s\n`), k);
    await page.waitForFunction(([m, k]) => new RegExp(`DATE${k}-\\d`).test((window.xnu?.output || '').slice(m)), [m, k], { timeout: 600000, polling: 250 });
    R['date' + k] = sec(t); log(`date${k} ${R['date' + k]}`);
  }
  if (has('apps')) {
    // macOS reopens what ran at the last shutdown (TextEdit, from the previous run on this profile): then this boot has no first
    // launch. Say so, and end it before the launches.
    {
      const m = (await out_()).length;
      await page.evaluate(() => xnu.type('if pgrep -x TextEdit >/dev/null; then echo PRE-RUN$((1+1)); pkill -x TextEdit; sleep 8; pkill -9 -x TextEdit; fi; echo PRE-$((60+1))\n'));
      await page.waitForFunction((m) => /PRE-61/.test((window.xnu?.output || '').slice(m)), m, { timeout: 300000, polling: 1000 }).catch(() => {});
      R.teRelaunchedAtLogin = /PRE-RUN2/.test((await out_()).slice(m));
      if (R.teRelaunchedAtLogin) await page.waitForTimeout(10000);
    }
    for (const k of [1, 2]) {
      const t = Date.now(), m = (await out_()).length;
      await page.evaluate((k) => xnu.type(`launchctl asuser 501 /usr/bin/open -a TextEdit; echo OPEN${k}-$((40+${k}))\n`), k);
      let n = 0;
      for (; n * every < win; n++) {
        await shot(`te${k}-${String(Math.round(n * every)).padStart(3, '0')}`);
        const o2 = (await out_()).slice(m);
        if (!R['te' + k + 'open'] && new RegExp(`OPEN${k}-${40 + k}`).test(o2)) R['te' + k + 'open'] = sec(t);
        await page.waitForTimeout(every * 1000);
      }
      log(`te${k}: open returned ${R['te' + k + 'open'] ?? '-'} s, screenshots to ${n * every} s`);
      // quit it (osascript's quit did not end it in time in Chrome: the second launch found the window still there), and say so
      await page.evaluate((k) => xnu.type(`pkill -x TextEdit; sleep 5; pgrep -x TextEdit >/dev/null && pkill -9 -x TextEdit; sleep 5; pgrep -x TextEdit >/dev/null || echo GONE${k}-$((50+${k}))\n`), k);
      await page.waitForFunction((k) => new RegExp(`GONE${k}-${50 + k}`).test(window.xnu?.output || ''), k, { timeout: 300000, polling: 1000 }).catch(() => { R['te' + k + 'notGone'] = true; });
      await page.waitForTimeout(15000);
    }
  }
  R.crashes = ((await out_()).match(/crash: pid \d+ \(\w+/g) || []).map((s) => s.replace('crash: pid ', ''));
  R.disk = ((await out_()).match(/\[disk\][^\r\n]*/g) || []).slice(-1)[0] ?? null;
  R.loop = ((await out_()).match(/\[loop\] \d+ s[^\r\n]*/g) || []).slice(-1)[0] ?? null;
  if (has('shutdown')) {
    // nothing for the next boot on this profile to reopen (the saved state and loginwindow's relaunch list)
    await page.evaluate(() => xnu.type("pkill -x TextEdit; sleep 3; rm -rf /Users/*/Library/Saved\\ Application\\ State/com.apple.TextEdit.savedState /Users/*/Library/Containers/com.apple.TextEdit/Data/Library/Saved\\ Application\\ State /Users/*/Library/Preferences/ByHost/com.apple.loginwindow.*; sync; shutdown -h now\n"));
    await page.waitForFunction(() => ['done', 'error'].includes(window.xnu?.state), null, { timeout: 600000, polling: 1000 }).catch(() => {});
    R.shutdown = sec(t0);
  }
} catch (e) { R.error = e.message.split('\n')[0]; await shot('error'); }
fs.writeFileSync(path.join(out, 'output.txt'), await out_().catch(() => ''));
console.log(JSON.stringify(R));
await ctx.close();
