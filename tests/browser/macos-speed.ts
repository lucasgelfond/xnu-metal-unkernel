// (Single runs: use w32w64.ts, jit-macos.ts for repeats.) macOS single-user in each browser, raw image in place (?direct=1): time to a
// shell prompt and to run a few commands, per kernel build (w64 + JIT vs w32).
import { chromium, firefox, webkit } from '@playwright/test';
const base = process.argv[2] || 'http://localhost:8089/';
const img = process.argv[3] || '../../work/macos-cli.img';
const which = (process.argv[4] || 'chromium,firefox,webkit').split(',');
const variants = [['w64 jit', 'w32=0'], ['w32 jit', 'w32=1'], ['w32 nojit', 'w32=1&XNU_JIT=0']];
const B = { chromium, firefox, webkit };
for (const bn of which) {
  const b = await B[bn].launch();
  for (const [vn, v] of variants) {
    const ctx = await b.newContext(); const page = await ctx.newPage();
    const t0 = Date.now();
    await page.goto(base + `?direct=1&single=1&XNU_DISK_RO=1&${v}`);
    await page.setInputFiles('#file', img);
    let tPrompt = null, tDone = null, err = null;
    try {
      await page.waitForFunction(() => /root# $/.test(window.xnu.output) || window.xnu.state === 'error', null, { timeout: 300000, polling: 200 });
      tPrompt = (Date.now() - t0) / 1000;
      await page.evaluate(() => window.xnu.type('sw_vers; ls /usr/bin | wc -l; echo DONE-$((6*7))\n'));
      await page.waitForFunction(() => /DONE-42/.test(window.xnu.output) || window.xnu.state === 'error', null, { timeout: 300000, polling: 200 });
      tDone = (Date.now() - t0) / 1000;
    } catch (e) { err = e.message.split('\n')[0]; }
    const x = await page.evaluate(() => ({ s: window.xnu.state, e: window.xnu.error, pv: (window.xnu.output.match(/ProductVersion:\s+(\S+)/) || [])[1] })).catch(() => ({ s: 'crashed' }));
    console.log(`${bn.padEnd(9)} ${vn.padEnd(8)} prompt ${tPrompt ?? '-'} s, commands done ${tDone ?? '-'} s, ${x.s} ${x.pv || ''} ${(x.e || err || '').slice(0, 120)}`);
    await ctx.close();
  }
  await b.close();
}
