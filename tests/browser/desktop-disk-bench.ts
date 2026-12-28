// Multi-user desktop in installed Chrome (headed, GPU), one boot per run: page load -> console prompt -> Dock+Finder -> `open -a TextEdit`
// -> window seen (screenshots every 2 s, timestamped in shots.json; look at them), with the disk counters (xnu.diskStats()) at each mark.
//   node desktop-disk-bench.ts --base http://127.0.0.1:8091/ --profile DIR --out DIR [--img IMG] [--q 'cache=0'] [--settle 60] [--boots 1]
// --img: picked through #file (the owner's path); without it the query must say what to boot (disk=opfs).
// Variants: A `--q cache=0`; B no q, boots 2 (the second is warm); C first `--q 'import=1&raw=1'` (import time = the status log), then `--q disk=opfs` w/o --img.
// Every boot ends with a clean `shutdown -h now` so the next boot of the profile sees a clean disk. Timed runs: take work/.timing-lock.
import { chromium } from '@playwright/test';
import * as P from '../desktop/pix.ts';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
declare const xnu: any;
const a = process.argv.slice(2), o = (n: string, d?: any) => { const i = a.indexOf('--' + n); return i < 0 ? d : a[i + 1]; };
const fast = o('fast', '0') === '1';   // --fast=1: `sync` and close the browser (the way a tab is closed) instead of a clean shutdown (~12 min in the guest)
const base = o('base', 'http://127.0.0.1:8091/'), img = o('img'), q = o('q', ''), out = o('out'), settle = +o('settle', 60), boots = +o('boots', 1), profile = o('profile');
const log = (m) => console.error(`[${new Date().toTimeString().slice(0, 8)}] ${m}`);
const sec = (t0) => +((Date.now() - t0) / 1000).toFixed(1);
for (let b = 1; b <= boots; b++) {
  const dir = path.join(out, `boot${b}`); fs.mkdirSync(dir, { recursive: true });
  const ctx = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: false, viewport: { width: 1100, height: 900 }, args: ['--enable-unsafe-webgpu', '--enable-gpu'] });
  const page = ctx.pages()[0] ?? await ctx.newPage();
  const opfsList = () => tmo(page.evaluate(async () => { const out = []; const walk = async (d, p) => { for await (const [n, h] of d.entries()) { if (h.kind === 'file') out.push([p + n, (await h.getFile()).size]); else await walk(h, p + n + '/'); } }; await walk(await navigator.storage.getDirectory(), ''); return out; })).catch(() => null);
  const R: Record<string, any> = { boot: b, q, load: os.loadavg().map((x) => +x.toFixed(2)) }, shots = [], status = [];
  const tmo = (p, ms = 20000) => Promise.race([p, new Promise((r) => setTimeout(() => r(null), ms))]);   // a stalled page must not hang the loop
  const outp = async () => (await tmo(page.evaluate(() => window.xnu?.output || ''))) ?? '';
  const ds = () => tmo(page.evaluate(() => window.xnu.diskStats())).catch(() => null);
  const shot = async (name, t0) => { shots.push([name, sec(t0)]); await page.screenshot({ path: path.join(dir, name + '.png') }).catch(() => {}); };
  const waitOut = (re, ms) => page.waitForFunction((s) => new RegExp(s).test(window.xnu?.output || '') || window.xnu?.state === 'error', re.source, { timeout: ms, polling: 500 });
  await page.goto(base + '?multiuser=1&gpu=1&fps=1&w32=0&XNU_DRAM_MIB=4096&XNU_BOOTARGS=-disable_aslr&XNU_TIMEOUT=0&XNU_STATS_MS=30000' + (q ? '&' + q : ''));
  R.opfsAtStart = await opfsList();
  const t0 = Date.now();
  if (img) await page.setInputFiles('#file', img);
  let stop = false;
  const poll = (async () => { let last = ''; while (!stop) { const s = await page.evaluate(() => window.xnu?.status || '').catch(() => ''); const k = s.replace(/\d+/g, '#'); if (k !== last) { last = k; status.push([sec(t0), s]); } await new Promise((r) => setTimeout(r, 400)); } })();
  try {
    await waitOut(/xnu-wasm# /, 2400000); R.prompt = sec(t0); R.dsPrompt = await ds(); log(`prompt ${R.prompt}`);
    await page.evaluate(() => xnu.type('set +H; s0=$(date +%s); n=0; while [ $n -lt 1500 ]; do n=$((n+1)); pgrep -x Dock >/dev/null && pgrep -x Finder >/dev/null && break; sleep 1; done; echo gi-dock-$((40+2))\n'));
    await waitOut(/gi-dock-42/, 2400000); R.dock = sec(t0); R.dsDock = await ds(); await shot('dock', t0); log(`dock ${R.dock}`);
    for (let i = 0; i < settle / 10; i++) { await page.waitForTimeout(10000); }
    await shot('settled', t0);
    R.dsSettled = await ds();
    const m = (await outp()).length, t = Date.now(); R.openStart = sec(t0);
    await page.evaluate(() => xnu.type('launchctl asuser 501 /usr/bin/open -a TextEdit; echo OPEN-$((40+1))\n'));
    // screenshots every ~3 s until the window is seen (a change over >5% of the screen area against the first shot: TextEdit's window)
    // and 15 s more, or ~10 minutes; also the counters every ~15 s
    let base = null, after = 0;
    for (let n = 0; n < 300; n++) {
      const name = `te-${String(n).padStart(3, '0')}`;
      const buf = await tmo(page.screenshot({ path: path.join(dir, name + '.png'), timeout: 15000 }).catch(() => null)); shots.push([name, sec(t)]);
      if (buf) { const im = P.decodePng(buf); if (!base) base = im; else if (!R.windowSeen) { const f = P.diffFraction(base, im, [80, 180, 900, 600]); if (f > 0.05) { R.windowSeen = sec(t); R.windowShot = name; R.dsWindow = await ds(); } } }
      if (!R.openReturned && /OPEN-41/.test((await outp()).slice(m))) { R.openReturned = sec(t); R.dsOpen = await ds(); }
      if (n % 5 === 4) (R.dsTrail ??= []).push([sec(t), await ds()]);
      if (R.windowSeen && ++after > 5) break;
      await page.waitForTimeout(2000);
    }
    R.dsEnd = await ds();
    R.crashes = ((await outp()).match(/crash: pid \d+ \(\w+/g) || []);
    R.loop = ((await outp()).match(/\[loop\][^\r\n]*/g) || []).slice(-2);
    R.est = await page.evaluate(async () => Math.round((await navigator.storage.estimate()).usage / 2 ** 20));
    R.opfsAtEnd = await opfsList();
    if (fast) { await page.evaluate(() => xnu.type('sync\n')); await page.waitForTimeout(15000); R.shutdown = 'fast-close'; } else {
    await page.evaluate(() => xnu.type('sync; shutdown -h now\n'));
    await page.waitForFunction(() => ['done', 'error'].includes(window.xnu?.state), null, { timeout: 600000, polling: 1000 }).catch(() => {});
    R.shutdown = sec(t0); }
  } catch (e) { R.error = e.message.split('\n')[0]; await shot('error', t0); }
  stop = true; await poll;
  R.status = status; R.shots = shots;
  fs.writeFileSync(path.join(dir, 'output.txt'), await outp().catch(() => ''));
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(R, null, 1));
  console.log(JSON.stringify({ ...R, status: status.slice(0, 40), shots: undefined }));
  await ctx.close();
}
