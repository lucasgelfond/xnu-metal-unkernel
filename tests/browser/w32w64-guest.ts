// A RAM-disk guest's kernel boot time (stats.bootMs), 32-bit vs memory64 kernel, alternating N times, with load:
// node w32w64-guest.ts [BASE] [browser] [guest] [N]
import { chromium, firefox, webkit } from '@playwright/test';
import os from 'node:os';
const [base = 'http://localhost:8089/', bn = 'firefox', guest = 'mem_static', n = '3'] = process.argv.slice(2);
const b = await { chromium, firefox, webkit }[bn].launch();
for (let i = 0; i < Number(n); i++) for (const [k, q] of [['w32', 'w32=1'], ['w64', 'w32=0']]) {
  const page = await (await b.newContext()).newPage();
  await page.goto(base + `?XNU_TIMEOUT=60&probe=0&${q}`);
  await page.setInputFiles('#file', `../darwin/mac-built/${guest}`);
  await page.waitForFunction(() => window.xnu.state === 'done' || window.xnu.state === 'error', null, { timeout: 120000, polling: 50 }).catch(() => {});
  const st = await page.evaluate(() => window.xnu.stats);
  console.log(`${bn} ${guest} ${k} boot ${st?.bootMs} ms (load ${os.loadavg()[0].toFixed(0)})`);
  await page.context().close();
}
await b.close();
