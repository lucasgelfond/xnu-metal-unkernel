// kwemu's JIT on real macOS work per browser: boot single-user (not timed), then time a command mix
// (perl loop, find, sort, ls -R, sha); JIT off vs on alternating in one run; JIT compiles/ms after.
// node jit-work.ts [BASE] [browser] [extra query for jit-on]
import { chromium, firefox, webkit } from '@playwright/test';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
// CPU seconds of this process's descendants (the browser): unlike wall time, little affected by a busy machine
function cpu() {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,time=']).toString().trim().split('\n').map((l) => l.trim().split(/\s+/));
  const kids = new Map(), t = new Map();
  for (const [pid, ppid, time] of rows) { (kids.get(+ppid) ?? kids.set(+ppid, []).get(+ppid)).push(+pid); const m = time.match(/(?:(\d+)-)?(?:(\d+):)?(\d+):([\d.]+)/); t.set(+pid, ((+(m[1]||0)) * 24 + (+(m[2]||0))) * 3600 + (+m[3]) * 60 + (+m[4])); }
  let sum = 0; const go = (p) => { for (const c of kids.get(p) ?? []) { sum += t.get(c) ?? 0; go(c); } };
  go(process.pid); return sum;
}
const [base = 'http://localhost:8089/', bn = 'firefox', extra = ''] = process.argv.slice(2);
const b = await { chromium, firefox, webkit }[bn].launch();
const CMD = "time (perl -e '$s=0; for $i (1..300000) { $s += $i % 7 } print \"$s\\n\"'; find /usr/share -type f | wc -l; ls -R /System/Library/CoreServices > /dev/null; awk 'BEGIN{for(i=0;i<200000;i++)s+=i*i; print s}'; shasum -a 256 /bin/bash); echo WORK-DONE\n";
console.log(`${bn} work, load ${os.loadavg().map((x) => x.toFixed(0)).join(' ')}, jit-on query "${extra}"`);
for (const [vn, v] of [['jit off', 'XNU_JIT=0'], ['jit on', extra], ['jit off', 'XNU_JIT=0'], ['jit on', extra]]) {
  const page = await (await b.newContext()).newPage();
  await page.goto(base + `?direct=1&single=1&XNU_DISK_RO=1&probe=0&w32=1&${v}`);
  await page.setInputFiles('#file', '../../work/macos-cli.img');
  let t = null, tc = null;
  try {
    await page.waitForFunction(() => /root# $/.test(window.xnu.output), null, { timeout: 300000, polling: 100 });
    const t0 = Date.now(), c0 = cpu();
    await page.evaluate((c) => window.xnu.type(c), CMD);
    await page.waitForFunction(() => /\nWORK-DONE/.test(window.xnu.output), null, { timeout: 600000, polling: 100 });
    t = (Date.now() - t0) / 1000; tc = cpu() - c0;
  } catch (e) { console.log('  ', e.message.split('\n')[0]); }
  await page.waitForTimeout(1500);
  const ds = await page.evaluate(() => window.xnu.diskStats()).catch(() => null);
  const real = await page.evaluate(() => (window.xnu.output.match(/real\s+(\S+)/) || [])[1]).catch(() => null);
  console.log(`  ${vn.padEnd(8)} work ${t ?? '-'} s (guest real ${real}), cpu ${tc?.toFixed(1)} s, jit compiles ${ds?.jitCompiles}, jit ms ${Math.round(ds?.jitMs ?? 0)}`);
  await page.context().close();
}
await b.close();
