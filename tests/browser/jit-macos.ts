// kwemu's JIT in a macOS single-user boot per browser: time to a root shell, JIT off vs on
// (alternating, same run), and the JIT's compiles and ms in kw_host_jit_compile at the prompt.
// node jit-macos.ts [BASE] [browser] [extra query for the jit-on runs]
import { chromium, firefox, webkit } from '@playwright/test';
import os from 'node:os';
const [base = 'http://localhost:8089/', bn = 'firefox', extra = ''] = process.argv.slice(2);
const img = '../../work/macos-cli.img';
const b = await { chromium, firefox, webkit }[bn].launch();
console.log(`${bn} macOS single-user, load ${os.loadavg().map((x) => x.toFixed(0)).join(' ')}, jit-on query "${extra}"`);
for (const [vn, v] of [['jit off', 'XNU_JIT=0'], ['jit on', extra], ['jit off', 'XNU_JIT=0'], ['jit on', extra]]) {
  const page = await (await b.newContext()).newPage();
  const t0 = Date.now();
  await page.goto(base + `?direct=1&single=1&XNU_DISK_RO=1&probe=0&w32=1&${v}`);
  await page.setInputFiles('#file', img);
  let tp = null;
  try { await page.waitForFunction(() => /root# $/.test(window.xnu.output) || window.xnu.state === 'error', null, { timeout: 300000, polling: 100 }); tp = (Date.now() - t0) / 1000; } catch {}
  await page.waitForTimeout(1500);
  const ds = await page.evaluate(() => window.xnu.diskStats()).catch(() => null);
  console.log(`  ${vn.padEnd(8)} prompt ${tp ?? '-'} s, jit compiles ${ds?.jitCompiles}, jit ms ${Math.round(ds?.jitMs ?? 0)}`);
  await page.context().close();
}
await b.close();
