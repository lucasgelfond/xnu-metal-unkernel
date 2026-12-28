// One guest (mem_static) per browser x kernel build: boot time and whether it ran.
import { chromium, firefox, webkit } from '@playwright/test';
const base = process.argv[2] || 'http://localhost:8089/';
const guest = process.argv[3] || '../darwin/mac-built/mem_static';
const variants = [['w64 jit', ''], ['w64 nojit', 'XNU_JIT=0'], ['w32', 'w32=1']];
for (const [bn, bt] of [['chromium', chromium], ['firefox', firefox], ['webkit', webkit]] as [string, typeof chromium][]) {
  const b = await bt.launch();
  for (const [vn, v] of variants) {
    const ctx = await b.newContext(); const page = await ctx.newPage();
    const t0 = Date.now();
    await page.goto(base + `?XNU_TIMEOUT=60&${v}`);
    await page.setInputFiles('#file', guest);
    try { await page.waitForFunction(() => window.xnu.state === 'done' || window.xnu.state === 'error', null, { timeout: 120000, polling: 100 }); } catch {}
    const r: any = await page.evaluate(() => ({ s: window.xnu.state, st: window.xnu.stats, e: window.xnu.error, ok: /exit status 0/.test(window.xnu.output) })).catch(() => ({ s: 'crashed' }));
    console.log(`${bn.padEnd(9)} ${vn.padEnd(10)} ${r.s}${r.ok ? ' ok' : ''} boot ${r.st?.bootMs ?? '-'} ms, total ${((Date.now() - t0) / 1000).toFixed(1)} s${r.e ? ' ' + r.e.slice(0, 100) : ''}`);
    await ctx.close();
  }
  await b.close();
}
