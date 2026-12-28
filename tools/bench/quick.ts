#!/usr/bin/env node
// quick.ts: a ~2 minute proxy for "does this build make the guest faster". Boots the 4-CPU SMP kernel in Node (single-user,
// read-only CLI image), runs tools/bench/quick-workload.sh (4 workers at once: process launch, memcpy, syscalls, compute) and
// prints one JSON line. With --ab it runs two kernel dirs interleaved (A B A B ...) and prints the medians and spreads.
//   node tools/bench/quick.ts --kernel DIR [--cpus 4] [--img FILE] [--label NAME]
//   node tools/bench/quick.ts --ab DIR_A DIR_B [-n 3] [--no-warmup] [--cpus-a 4 --cpus-b 4]
// DIR holds xnu.wasm, kwemu.wasm, xnu-cpu.wasm, kwemu-cpu.wasm (work/site-smp/shared, or a build's shared/; DIR/shared is found too).
// Heavy: run it through quick.sh (takes the machine lock).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
// the main checkout (this may be a worktree: work/ images live in the main one)
const main = process.env.QUICK_ROOT || path.resolve(repo, fs.statSync(path.join(repo, '.git')).isFile() ? '../..' : '.');
const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const flag = (n) => argv.includes(n);
const defaultCpus = Number(opt('--cpus', 4));
const img = opt('--img', path.join(main, 'work/macos-cli.img'));
const runTimeout = Number(opt('--timeout', 300));
const node = process.execPath;

function kernelDir(d) {
  for (const c of [d, path.join(d, 'shared')]) if (fs.existsSync(path.join(c, 'xnu.wasm'))) return path.resolve(c);
  throw new Error(`no xnu.wasm in ${d}`);
}

const median = (a) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
// spread: (max - min) / median, in percent
const spread = (a) => (100 * (Math.max(...a) - Math.min(...a))) / median(a);
const r3 = (x) => Math.round(x * 1000) / 1000;

const inputLines = fs.readFileSync(opt('--workload', path.join(here, 'quick-workload.sh')), 'utf8').split('\n').filter((l) => l && !l.startsWith('#'));
const PHASES = [...new Set(inputLines.filter((l) => l.startsWith('echo QB:BEGIN:')).map((l) => l.slice(14)))];

async function runOnce(dir, label, cpus = defaultCpus) {
  const kd = kernelDir(dir);
  const inFile = path.join(fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'quick-')), 'in.txt');
  fs.writeFileSync(inFile, inputLines.join('\n') + '\n');
  const env = {
    ...process.env, XNU_CPUS: String(cpus), XNU_KW_STATS: '1', XNU_BOOTARGS: '-s', XNU_DISK_RO: '1', XNU_TIMEOUT: String(runTimeout),
  };
  const t0 = Date.now();
  const child = spawn(node, ['--max-old-space-size=4096', path.join(repo, 'tools/xnu-node/run.ts'), path.join(kd, 'xnu.wasm'), '--boot', '--disk', img, '--input', inFile],
    { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const killer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, (runTimeout + 30) * 1000);   // our own child, by handle
  const res: Record<string, any> = { label, kernel: kd, cpus, phases: {}, ok: false, extra: [] };
  const hostT = {};
  let buf = '', cur = null, all = '';
  const onLine = (line) => {
    const now = (Date.now() - t0) / 1000;
    let m;
    if ((m = /^QB:READY/.exec(line))) res.boot_s = r3(now);
    else if ((m = /^QB:BEGIN:(\w+)/.exec(line))) { cur = m[1]; hostT[cur] = { b: now }; }
    else if ((m = /^QB:END:(\w+)/.exec(line))) { if (hostT[m[1]]) hostT[m[1]].e = now; }
    else if ((m = /^QT ([\d.]+) ([\d.]+) ([\d.]+)/.exec(line)) && cur && hostT[cur] && hostT[cur].e === undefined) hostT[cur].g = [Number(m[1]), Number(m[2]), Number(m[3])];
    else if (/^QB:DONE/.test(line)) res.done_s = r3(now);
    else if ((m = /^\[host\] CPU user ([\d.]+) s, system ([\d.]+) s/.exec(line))) { res.host_cpu_user_s = Number(m[1]); res.host_cpu_sys_s = Number(m[2]); }
    else if (/^\[(kwemu|smpstat|idle)\]/.test(line)) res.extra.push(line.slice(0, 400));
    else if (/panic\(|crash: pid|stopped after/.test(line)) (res.problems ??= []).push(line.slice(0, 200));
  };
  const feed = (d) => { all += d; if (all.length > 4e6) all = all.slice(-2e6); buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i).replace(/\r$/, '')); buf = buf.slice(i + 1); } };
  child.stdout.on('data', (d) => feed(d.toString('latin1')));
  child.stderr.on('data', (d) => feed(d.toString('latin1')));
  const code = await new Promise((r) => child.on('exit', (c, s) => r(c ?? s)));
  clearTimeout(killer);
  if (buf) onLine(buf);
  res.exit = code; res.wall_s = r3((Date.now() - t0) / 1000);
  let total_h = 0, total_g = 0, complete = true;
  for (const p of PHASES) {
    const h = hostT[p];
    if (!h || h.e === undefined || !h.g) { complete = false; continue; }
    res.phases[p] = { host_s: r3(h.e - h.b), guest_s: h.g[0], guest_user_s: h.g[1], guest_sys_s: h.g[2] };
    total_h += h.e - h.b; total_g += h.g[0];
  }
  res.workload_host_s = r3(total_h); res.workload_guest_s = r3(total_g);
  res.ok = complete && code === 0;
  if (!res.ok) res.tail = all.slice(-1500);
  if (process.env.QUICK_LOG) fs.writeFileSync(`${process.env.QUICK_LOG}.${label}.log`, all, 'latin1');   // the console, last ~2 MB
  fs.rmSync(path.dirname(inFile), { recursive: true, force: true });
  return res;
}

const slim = (r) => ({ ...r, extra: undefined, kwemu: r.extra.filter((l) => l.startsWith('[kwemu] insns')).map((l) => l.slice(8)).join(' | ') || undefined, smp: r.extra.filter((l) => l.startsWith('[smpstat]')).slice(-1)[0] });

if (flag('--ab')) {
  const i = argv.indexOf('--ab'), dirs = [argv[i + 1], argv[i + 2]], n = Number(opt('-n', 3));
  const runs = { A: [], B: [] }, cA = Number(opt('--cpus-a', defaultCpus)), cB = Number(opt('--cpus-b', defaultCpus));
  if (!flag('--no-warmup')) { const w = await runOnce(dirs[0], 'warmup', cA); console.error(`warmup ${w.ok ? w.workload_host_s : 'FAILED'} s`); }
  // order alternates (AB, BA, AB ...): a drift over the session (host caches, thermal) does not favour one arm
  for (let k = 0; k < n; k++) for (const [arm, d, c] of (k % 2 ? [['B', dirs[1], cB], ['A', dirs[0], cA]] : [['A', dirs[0], cA], ['B', dirs[1], cB]]) as [string, string, number][]) {
    const r = await runOnce(d, `${arm}${k + 1}`, c);
    console.error(`${r.label}: boot ${r.boot_s} s, workload ${r.workload_host_s} s (guest ${r.workload_guest_s} s), ${r.ok ? 'ok' : 'FAILED'}, run ${r.wall_s} s`);
    console.log(JSON.stringify({ run: slim(r) }));
    if (r.ok) runs[arm].push(r);
  }
  const sum = (arm) => {
    const rs = runs[arm], f = (get) => { const v = rs.map(get); return v.length ? { median: r3(median(v)), spread_pct: r3(spread(v)), runs: v.map(r3) } : null; };
    return { kernel: dirs[arm === 'A' ? 0 : 1], cpus: arm === 'A' ? cA : cB, n: rs.length, boot_s: f((r) => r.boot_s), workload_host_s: f((r) => r.workload_host_s), workload_guest_s: f((r) => r.workload_guest_s),
      host_cpu_user_s: f((r) => r.host_cpu_user_s), phases: Object.fromEntries(PHASES.map((p) => [p, { host_s: f((r) => r.phases[p].host_s), guest_s: f((r) => r.phases[p].guest_s) }])) };
  };
  const A = sum('A'), B = sum('B');
  const ratio = (a, b) => (a && b ? r3(b.median / a.median) : null);
  console.log(JSON.stringify({ ab: { A, B, B_over_A: { workload_host_s: ratio(A.workload_host_s, B.workload_host_s), workload_guest_s: ratio(A.workload_guest_s, B.workload_guest_s),
    host_cpu_user_s: ratio(A.host_cpu_user_s, B.host_cpu_user_s), phases: Object.fromEntries(PHASES.map((p) => [p, ratio(A.phases[p].host_s, B.phases[p].host_s)])) } } }));
} else {
  const r = await runOnce(opt('--kernel', path.join(main, 'work/site-smp/shared')), opt('--label', 'run'));
  console.log(JSON.stringify(slim(r)));
  process.exit(r.ok ? 0 : 1);
}
