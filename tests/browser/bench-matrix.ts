// CPU benchmark guest (tests/darwin/bench_static.c) per browser x kernel build x JIT:
// per-phase wall times from the timestamped console (XNU_TS=1).
//   node bench-matrix.ts [BASE_URL] [browsers]
import { chromium, firefox, webkit } from '@playwright/test';
const base = process.argv[2] || 'http://localhost:8089/';
const which = (process.argv[3] || 'chromium,firefox,webkit').split(',');
const B = { chromium, firefox, webkit };
const variants = [['w32 jit', 'w32=1'], ['w32 nojit', 'w32=1&XNU_JIT=0'], ['w64 jit', 'w32=0'], ['w64 nojit', 'w32=0&XNU_JIT=0']];
for (const bn of which) {
  const b = await B[bn].launch();
  for (const [vn, v] of variants) {
    const page = await (await b.newContext()).newPage();
    await page.goto(base + `?XNU_TS=1&XNU_TIMEOUT=300&probe=0&${v}`);
    await page.setInputFiles('#file', '../darwin/mac-built/bench_static');
    await page.waitForFunction(() => window.xnu.state === 'done' || window.xnu.state === 'error', null, { timeout: 400000, polling: 250 }).catch(() => {});
    const out = await page.evaluate(() => window.xnu.output).catch(() => '');
    const t: Record<string, number> = {};
    for (const m of out.matchAll(/\[(\d+) ms\] bench: (\w+)/g)) t[m[2]] = Number(m[1]);
    console.log(`${bn.padEnd(9)} ${vn.padEnd(10)} ` + (t.done ? `int ${t.mem - t.int} ms, mem ${t.call - t.mem} ms, call ${t.done - t.call} ms, total ${t.done - t.int} ms` : 'no result'));
    await page.context().close();
  }
  await b.close();
}
