// Several CPUs saved while they are busy (the stop-the-world of host/smp/smp.ts: CPUs in user code, in the kernel, idle, waiting for the lock).
//   node tests/snapshot/smp.test.ts BUILD_DIR [--cpus 4] [--trials 3] [--jobs 6] [--img IMG] [--keep]
// Each trial: a clone of the image boots single-user, starts JOBS programs that each compute a hash (a deterministic stream through shasum,
// CPU-bound, a pipe and a file written at the end), waits DELAY seconds (another each trial: the jobs are at other points) and is saved
// with the jobs running. The saved machine is resumed (its disk cloned) and the jobs must finish with the hash this Mac computes, files in place.
// (boot.test.ts --cpus N is the long test: suites, clocks, cycles, fsck. This one is about the moment of the save.)
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2), has = (n) => args.includes(n), opt = (n, d) => (has(n) ? args[args.indexOf(n) + 1] : d);
const cpus = Number(opt('--cpus', 4)), trials = Number(opt('--trials', 3)), jobs = Number(opt('--jobs', 6)), N = Number(opt('--n', 60000));
const build0 = path.resolve(args[0]), build = fs.existsSync(path.join(build0, 'shared/xnu.wasm')) ? path.join(build0, 'shared') : build0;
const img = path.resolve(opt('--img', path.join(root, 'work/macos-cli.img')));
const tmp = fs.mkdtempSync(path.join(root, 'work', 'snapsmp-')), at = (f) => path.join(tmp, f);
process.on('exit', () => { if (!has('--keep')) fs.rmSync(tmp, { recursive: true, force: true }); });
let failures = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures++; };
const expected = execFileSync('sh', ['-c', `seq 1 ${N} | shasum`], { encoding: 'utf8' }).trim();
async function run(name, lines, disk, flags) {
  while (execFileSync('ps', ['-axo', 'args='], { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n').some((l) => /^\S*node\s.*run\.mjs \S*xnu\.wasm/.test(l))) await new Promise((r) => setTimeout(r, 500));   // one boot at a time
  fs.writeFileSync(at('in'), lines.join('\n') + '\n');
  const t = Date.now(), p = spawn('nice', [process.execPath, path.join(root, 'tools/xnu-node/run.ts'), path.join(build, 'xnu.wasm'), '--disk', disk, '--input', at('in'), ...flags],
    { env: { ...process.env, XNU_CPUS: String(cpus), XNU_BOOTARGS: '-s', XNU_TIMEOUT: '900' } });
  let out = '';
  const add = (d) => { out += d.toString('latin1'); };
  p.stdout.on('data', add); p.stderr.on('data', add);
  const code = await new Promise((r) => p.on('exit', r));
  out = out.replace(/\r/g, '');
  fs.writeFileSync(at(name + '.log'), out);
  const m = out.match(/\[run\.mjs\] (resumed|snapshot) .*/g) ?? [];
  console.log(`     ${name}: ${((Date.now() - t) / 1000).toFixed(1)} s, exit ${code}${m.length ? '\n     ' + m.join('\n     ').replaceAll(tmp + '/', '') : ''}`);
  if (/panic\(|illegal instruction/.test(out)) check(false, `${name}: ${out.match(/.*(panic\(|illegal instruction).*/)[0].slice(0, 200)}`);
  return { out, code };
}
try {
  for (let t = 1; t <= trials; t++) {
    const delay = [0, 1, 3, 6, 10][(t - 1) % 5], d = at(`d${t}.img`), c = at(`c${t}.img`), snap = at(`s${t}`);
    execFileSync('cp', ['-c', img, d]);
    const start = ['mount -uw /', 'mkdir -p /tmp', ...Array.from({ length: jobs }, (_, j) => `(seq 1 ${N} | shasum > /tmp/r${j}.tmp; mv /tmp/r${j}.tmp /tmp/r${j}) &`), `sleep ${delay}`, 'echo launched'];
    const sv = await run(`save${t}`, start, d, ['--boot', '--snapshot-save', snap]);
    check(sv.code === 0 && fs.existsSync(snap) && /\[run\.mjs\] snapshot /.test(sv.out), `trial ${t} (${cpus} CPUs, ${jobs} jobs, saved ${delay} s after launching them): saved`);
    if (!fs.existsSync(snap)) continue;
    const rs = await run(`resume${t}`, ['for i in $(seq 1 300); do n=0; for j in ' + Array.from({ length: jobs }, (_, j) => j).join(' ') + '; do [ -f /tmp/r$j ] && n=$((n+1)); done; [ $n = ' + jobs + ' ] && break; sleep 1; done; echo FILES-$n',
      'for j in ' + Array.from({ length: jobs }, (_, j) => j).join(' ') + '; do cat /tmp/r$j; done', 'echo END-$((6*7))'], c, ['--snapshot-load', snap]);
    const hashes = (rs.out.split('END-42')[0].match(/^[0-9a-f]{40}  -$/gm) ?? []);
    check(/resumed/.test(rs.out) && new RegExp(`FILES-${jobs}\\n`).test(rs.out), `trial ${t}: resumed, all ${jobs} files appear`);
    check(hashes.length === jobs && hashes.every((h) => h === expected), `trial ${t}: every job's hash is ${expected.slice(0, 12)}... (${hashes.length} read: ${[...new Set(hashes)].map((h) => h.slice(0, 8)).join(',')})`);
    for (const f of [d, c, snap]) fs.rmSync(f, { force: true });
    for (const f of fs.readdirSync(tmp)) if (f.startsWith(path.basename(snap) + '.')) fs.rmSync(at(f), { force: true });
  }
} catch (e) { check(false, e.stack); }
console.log(failures ? `${failures} FAILED` : 'all passed');
if (has('--keep') || failures) console.log(`logs in ${tmp}`);
process.exit(failures ? 1 : 0);
