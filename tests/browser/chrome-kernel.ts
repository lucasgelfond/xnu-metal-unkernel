// Which kernel for Chrome: the 32-bit-memory build vs the memory64 build (both from the same
// --build dir), JIT on. Counterbalanced (ABBA ABBA, one discarded warm-up), wall time and
// browser CPU time (descendants of this process) for a boot to a shell and for a command mix,
// with the load average before each run: node chrome-kernel.ts [BASE] [disk image]
import { chromium } from '@playwright/test';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
const [base = 'http://localhost:8089/', img = '../../work/macos-cli.img'] = process.argv.slice(2);
function cpu() {   // CPU seconds of our descendants (the browser and its processes)
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,time=']).toString().trim().split('\n').map((l) => l.trim().split(/\s+/));
  const kids = new Map(), t = new Map();
  for (const [pid, ppid, time] of rows) { (kids.get(+ppid) ?? kids.set(+ppid, []).get(+ppid)).push(+pid); const m = time.match(/(?:(\d+)-)?(?:(\d+):)?(\d+):([\d.]+)/); t.set(+pid, ((+(m[1] || 0)) * 24 + (+(m[2] || 0))) * 3600 + (+m[3]) * 60 + (+m[4])); }
  let sum = 0; const go = (p) => { for (const c of kids.get(p) ?? []) { sum += t.get(c) ?? 0; go(c); } };
  go(process.pid); return sum;
}
const CMD = "time (perl -e '$s=0; for $i (1..300000) { $s += $i % 7 } print \"$s\\n\"'; find /usr/share -type f | wc -l; ls -R /System/Library/CoreServices > /dev/null; awk 'BEGIN{for(i=0;i<200000;i++)s+=i*i; print s}'; shasum -a 256 /bin/bash); echo WORK-DONE\n";
const rows = [];
async function run(k) {
  const b = await chromium.launch(), page = await (await b.newContext()).newPage();
  const r: Record<string, any> = { k, load: os.loadavg()[0].toFixed(0) };
  const t0 = Date.now(), c0 = cpu();
  try {
    await page.goto(base + `?direct=1&single=1&XNU_DISK_RO=1&probe=0&${k === 'w32' ? 'w32=1' : 'w32=0'}`);
    await page.setInputFiles('#file', img);
    await page.waitForFunction(() => /root# $/.test(window.xnu.output), null, { timeout: 300000, polling: 100 });
    r.bootWall = (Date.now() - t0) / 1000; r.bootCpu = cpu() - c0;
    const t1 = Date.now(), c1 = cpu();
    await page.evaluate((c) => window.xnu.type(c), CMD);
    await page.waitForFunction(() => /\nWORK-DONE/.test(window.xnu.output), null, { timeout: 600000, polling: 100 });
    r.workWall = (Date.now() - t1) / 1000; r.workCpu = cpu() - c1;
  } catch (e) { r.err = e.message.split('\n')[0]; }
  await b.close();
  return r;
}
await run('w32');   // warm-up (host page cache, browser profile), discarded
for (const k of ['w32', 'w64', 'w64', 'w32', 'w64', 'w32', 'w32', 'w64']) {
  const r = await run(k); rows.push(r);
  console.log(`${r.k} load ${r.load}: boot ${r.bootWall?.toFixed(1)} s (cpu ${r.bootCpu?.toFixed(1)}), work ${r.workWall?.toFixed(1)} s (cpu ${r.workCpu?.toFixed(1)}) ${r.err || ''}`);
}
const med = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1];
for (const f of ['bootWall', 'bootCpu', 'workWall', 'workCpu']) {
  const g = (k) => rows.filter((r) => r.k === k && r[f] !== undefined).map((r) => r[f]);
  console.log(`${f}: w32 [${g('w32').map((x) => x.toFixed(1))}] median ${med(g('w32'))?.toFixed(1)} | w64 [${g('w64').map((x) => x.toFixed(1))}] median ${med(g('w64'))?.toFixed(1)}`);
}
