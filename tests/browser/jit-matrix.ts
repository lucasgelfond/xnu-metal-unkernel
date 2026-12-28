// kwemu's JIT per browser: a guest's boot time and the JIT's own cost (compiles, ms in
// kw_host_jit_compile), JIT on vs off in the same run (the machine may be busy: compare
// within a run). node jit-matrix.ts [BASE] [browser] [guest] [extra query]
import { chromium, firefox, webkit } from '@playwright/test';
import os from 'node:os';
const [base = 'http://localhost:8089/', bn = 'firefox', guest = 'mem_static', extra = ''] = process.argv.slice(2);
const b = await { chromium, firefox, webkit }[bn].launch();
console.log(`${bn} ${guest} load ${os.loadavg().map((x) => x.toFixed(0)).join(' ')}`);
for (const [vn, v] of [['jit off', 'XNU_JIT=0'], ['jit on', ''], ['jit off', 'XNU_JIT=0'], ['jit on', '']]) {
  const page = await (await b.newContext()).newPage();
  await page.goto(base + `?XNU_TS=1&XNU_TIMEOUT=300&probe=0&w32=1&${v}&${extra}`);
  await page.setInputFiles('#file', `../darwin/mac-built/${guest}`);
  await page.waitForFunction(() => window.xnu.state === 'done' || window.xnu.state === 'error', null, { timeout: 400000, polling: 100 }).catch(() => {});
  const r: any = await page.evaluate(() => ({ st: window.xnu.stats, out: window.xnu.output })).catch(() => ({}));
  const t: Record<string, number> = {}; for (const m of (r.out || '').matchAll(/\[(\d+) ms\] bench: (\w+)/g)) t[m[2]] = Number(m[1]);
  console.log(`  ${vn.padEnd(8)} boot ${r.st?.bootMs} ms${t.done ? `, bench ${t.done - t.int} ms` : ''}, jit ${JSON.stringify(r.st?.jit)}`);
  await page.context().close();
}
await b.close();
