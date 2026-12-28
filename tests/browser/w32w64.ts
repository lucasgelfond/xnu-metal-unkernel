// macOS single-user boot to a shell, 32-bit-memory kernel vs memory64 kernel, alternating A/B N times in one
// process (JIT at its default), with the load average at each run: node w32w64.ts [BASE] [browser] [N]
import { chromium, firefox, webkit } from '@playwright/test';
import os from 'node:os';
const [base = 'http://localhost:8089/', bn = 'firefox', n = '3'] = process.argv.slice(2);
const b = await { chromium, firefox, webkit }[bn].launch();
const res = { w32: [], w64: [] };
for (let i = 0; i < Number(n); i++) for (const [k, q] of [['w32', 'w32=1'], ['w64', 'w32=0']]) {
  const page = await (await b.newContext()).newPage();
  const t0 = Date.now();
  await page.goto(base + `?direct=1&single=1&XNU_DISK_RO=1&probe=0&${q}`);
  await page.setInputFiles('#file', '../../work/macos-cli.img');
  let t = null;
  try { await page.waitForFunction(() => /root# $/.test(window.xnu.output), null, { timeout: 300000, polling: 100 }); t = (Date.now() - t0) / 1000; } catch {}
  res[k].push(t); console.log(`${bn} ${k} ${t ?? '-'} s (load ${os.loadavg()[0].toFixed(0)})`);
  await page.context().close();
}
const med = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1];
console.log(`${bn} median w32 ${med(res.w32)} s, w64 ${med(res.w64)} s`);
await b.close();
