// A booted macOS saved and resumed (run.mjs --snapshot-save/--snapshot-load), against the same boot left running.
//   node tests/snapshot/boot.test.ts BUILD_DIR [--cycles N] [--net] [--mu] [--noclock] [--kills N] [--img IMG] [--keep] [--cpus N]
// --cpus N: the SMP kernel (BUILD_DIR/shared/xnu.wasm, XNU_CPUS=N): every CPU stops for the save and starts again at the resume.
// --mu: multi-user (launchd's daemons, configd's DHCP, names resolved), prepared as tests/macos/run.py net-multi-user is; implies --net.
// Single-user on a clone of work/macos-cli.img (macOS, Node 24, 4 GB free). Part A (half of the shell and tools suites, a file workload,
// the probe tests/darwin/probes/snapprobe.c started) runs; then
//   reference:  part B in the same boot
//   resume 1+2: part B twice from one snapshot (its disk cloned)
//   cycles:     N times resume, a command, save, on the disk itself
//   kills:      N times, on the disk itself: resume, work, save, SIGKILL at a random moment; what is left is resumed or boots normally
//   end:        halt; fsck_hfs of the image; and a stopped (not halted) resumed machine's image boots and fscks clean
// Checked: the suites' answers (equal to the reference's), files written before and after, the probe's memory, clocks (never back; mach_absolute
// continues, continuous time and the calendar move by the real time), timers (a one-shot fires once, a calendar one at its time),
// random numbers (the two resumes differ), process times, refusals (stale disk, another kernel), the resume's memory (hash, in run.mjs).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2), has = (n) => args.includes(n), opt = (n, d) => (has(n) ? args[args.indexOf(n) + 1] : d);
const noclock = has('--noclock');   // a kernel without xnu_wasm_resumed: its clock and random numbers are not checked
const cpus = Number(opt('--cpus', 0)), build0 = path.resolve(args[0]), build = cpus && fs.existsSync(path.join(build0, 'shared/xnu.wasm')) ? path.join(build0, 'shared') : build0, img = path.resolve(opt('--img', path.join(root, 'work/macos-cli.img'))), cycles = Number(opt('--cycles', 3)), kills = Number(opt('--kills', 0)), mu = has('--mu'), useNet = mu || has('--net');
const tmp = fs.mkdtempSync(path.join(root, 'work', 'snap-')), at = (f) => path.join(tmp, f);
process.on('exit', () => { if (!has('--keep')) fs.rmSync(tmp, { recursive: true, force: true }); });
process.on('SIGINT', () => process.exit(130)); process.on('SIGTERM', () => process.exit(143));
let failures = 0;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures++; };
const free = () => Number(execFileSync('df', ['-k', tmp], { encoding: 'utf8' }).trim().split('\n').at(-1).split(/\s+/)[3]) / 2 ** 20;
const clone = (a, b) => { fs.rmSync(b, { force: true }); execFileSync('cp', ['-c', a, b]); };

// one run.mjs; input lines; what it printed (the console, '\r' removed), seconds. Async: the test's own TCP server must answer
async function run(name, lines, disk, flags = [], env = {}, killAfter = 0) {
  const boots = () => execFileSync('ps', ['-axo', 'args='], { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n').some((l) => /^\S*node\s.*run\.mjs \S*xnu\.wasm/.test(l));
  while (boots()) await new Promise((r) => setTimeout(r, 500));   // one boot at a time on this machine
  if (free() < 4) throw new Error(`${free().toFixed(1)} GiB free: 4 needed`);
  fs.writeFileSync(at('in'), lines.join('\n') + '\n');
  const t = Date.now(), p = spawn('nice', [process.execPath, path.join(root, 'tools/xnu-node/run.ts'), path.join(build, 'xnu.wasm'), '--disk', disk, '--input', at('in'), ...(useNet ? ['--net'] : []), ...flags],
    { env: { ...process.env, ...(noclock ? { XNU_SNAPSHOT_NOCLOCK: '1' } : {}), ...(cpus ? { XNU_CPUS: String(cpus) } : {}), XNU_BOOTARGS: '-s', XNU_TIMEOUT: mu ? '1800' : '900', ...env } });
  let out = '';
  const add = (d) => { out += d.toString('latin1'); fs.appendFileSync(at(name + '.log'), d); };
  fs.rmSync(at(name + '.log'), { force: true }); p.stdout.on('data', add); p.stderr.on('data', add);
  if (killAfter) setTimeout(() => p.kill('SIGKILL'), killAfter);   // (nice execs: this is node)
  const code = await new Promise((r) => p.on('exit', r));
  out = out.replace(/\r/g, '');
  fs.writeFileSync(at(name + '.log'), out);
  if (/panic\(|illegal instruction/.test(out)) check(false, `${name}: ${out.match(/.*(panic\(|illegal instruction).*/)[0].slice(0, 200)}`);
  const m = out.match(/\[run\.mjs\] (resumed|snapshot) .*/g) ?? [];
  console.log(`     ${name}: ${((Date.now() - t) / 1000).toFixed(1)} s, exit ${code}${m.length ? '\n     ' + m.join('\n     ').replaceAll(tmp + '/', '') : ''}`);
  return { out, code };
}
// fsck_hfs (this Mac's) of an image's HFS+ volume, nothing written
function fsckOf(img) {
  const dev = execFileSync('hdiutil', ['attach', '-imagekey', 'diskimage-class=CRawDiskImage', '-readonly', '-nomount', '-noverify', img], { encoding: 'utf8' }).split('\n').map((l) => l.split(/\s+/)).filter((w) => /^\/dev\//.test(w[0]));
  try { return execFileSync('/sbin/fsck_hfs', ['-n', '-f', dev.find((w) => /HFS/.test(w[1]))[0].replace('/dev/disk', '/dev/rdisk')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return `${e.message} ${e.stdout}`; }
  finally { execFileSync('hdiutil', ['detach', '-quiet', dev[0][0]]); }
}

// the lines between the markers "<<name" and ">>name" that the script echoes
// the console's log lines (times and pids) and what daemons print at any moment (multi-user: launchd's corpse limit, the swap file thread)
const tidy = (t) => t?.split('\n').filter((l) => !/^com\.apple\.xpc\.launchd\||^xnu-wasm: |^\d{4}-\d\d-\d\d |^Process\[\d+\] crashed: |^Failed to open swap file |^  (Referenced from|Reason): /.test(l)).join('\n') ?? null;
const part = (out, name) => tidy(rawPart(out, name));
const rawPart = (out, name) => { const a = out.lastIndexOf(`\n<<${name}\n`), b = out.indexOf(`\n>>${name}\n`, a); return a < 0 || b < 0 ? null : out.slice(a + name.length + 4, b); };
const mark = (name, lines) => [`echo; echo '<<'${name}`, ...lines, `echo; echo '>>'${name}`];
const probeOf = (out, line) => { const m = out.match(new RegExp(`snapprobe: ${line} (abs=.*)`)); return m && Object.fromEntries(m[1].split(' ').map((kv) => kv.split('='))); };

// --- the probe, typed in
fs.mkdirSync(at('p/usr/local/bin'), { recursive: true });
execFileSync('cc', ['-arch', 'arm64e', '-O1', '-o', at('p/usr/local/bin/snapprobe'), path.join(root, 'tests/darwin/probes/snapprobe.c')]);
execFileSync('codesign', ['-s', '-', '-f', at('p/usr/local/bin/snapprobe')], { stdio: 'ignore' });
const b64 = execFileSync('tar', ['-czf', '-', '--no-mac-metadata', '-C', at('p'), 'usr']).toString('base64').match(/.{1,72}/g);
const suite = (f) => fs.readFileSync(path.join(root, 'tests/macos', f), 'utf8').split('\n').filter(Boolean);
const tools = suite('tools.txt').filter((l) => !/^(mount|mkdir|python3|echo 'puts|uptime|ps aux|vm_stat|df)/.test(l))
  .map((l) => l.replace('&& tar czf', '&& touch -t 202001010000 a.txt && tar czf'));   // (a tar holds the file's time: its gzip size would follow the clock)
const shell = suite('shell-basics.txt'), cut = Math.floor(tools.length / 2);
const say = (l) => `echo ${l} > /tmp/sp.fifo; for i in 1 2 3 4 5 6 7 8 9 10; do grep -q 'snapprobe: ${l} ' /tmp/sp.out && break; sleep 1; done; grep 'snapprobe: ${l} ' /tmp/sp.out`;
const tree = (d) => `cd ${d} && find . -type f | sort | xargs shasum | shasum; cd /`;
let hostPort = 0, conns = 0, ended = 0;
const server = net.createServer((s) => { conns++; s.on('error', () => {}); s.on('close', () => { ended++; }); });
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r)); hostPort = (server.address() as net.AddressInfo).port; server.unref();
// multi-user: the single-user preparation, "exit" (launchd goes on), and the wait for the network
const muPrep = mu ? execFileSync('python3', ['-c', 'import sys; sys.path.insert(0, sys.argv[1]); import run; print(open(run.net_multi_user_input()).read())', path.join(root, 'tests/macos')], { encoding: 'utf8', maxBuffer: 1 << 28 }).split('\n').filter(Boolean) : [];
const A = [...muPrep, 'mount -uw /', 'mkdir -p /var/run /tmp', 'rm -f /tmp/i', ...b64.map((l) => `echo ${l} >> /tmp/i`), 'base64 -D -i /tmp/i | tar -xzf - -C / && echo injected', 'mkfifo /tmp/sp.fifo',
  ...(useNet && !mu ? ['ifconfig en0 10.0.2.15 netmask 255.255.255.0 up', 'route add default 10.0.2.2'] : []),
  `/usr/local/bin/snapprobe /tmp/sp.fifo ${useNet ? `10.0.2.2 ${hostPort}` : ''} > /tmp/sp.out 2>&1 &`, 'sleep 2', say('start'),
  'V=shell-variable-kept', 'mkdir /tmp/t; cp -R /usr/share/zoneinfo /tmp/t/z; tar czf /tmp/t/z.tgz -C /tmp/t z',
  ...mark('treeA', [tree('/tmp/t')]), '(for i in $(seq 1 1000); do echo line $i; sleep 0.05; done > /tmp/bg.txt; echo done >> /tmp/bg.txt) &',
  ...mark('suiteA', [...tools.slice(0, cut), ...shell.slice(0, 4)]), say('before'), 'date +%s > /tmp/d0; date'];
const B = [...mark('B', ['echo $V', 'jobs | wc -l', ...tools.slice(cut), ...shell.slice(4), 'echo $((6*7))']), say('after'),
  ...(useNet ? mark('net', ['ping -c 2 10.0.2.2 | grep -c "64 bytes"', `echo hi | nc -w 5 10.0.2.2 ${hostPort}; echo nc $?`, 'curl -sS -m 20 -o /dev/null -w "HTTP %{http_code}\\n" http://1.1.1.1/',
    ...(mu ? ['perl -e "alarm 120; exec @ARGV" curl -sS -m 30 --retry 3 --retry-all-errors --retry-delay 5 -o /dev/null -w "by name %{http_code}\\n" https://github.com/', 'ipconfig getifaddr en0', 'scutil --dns | grep "nameserver.0." | head -1', 'perl -e "alarm 30; exec @ARGV" launchctl list > /tmp/ll; test $(wc -l < /tmp/ll) -gt 20 && echo launchctl-ok', 'perl -e "alarm 30; exec @ARGV" id root', 'perl -e "alarm 60; exec @ARGV" defaults write /tmp/snapdef k v; perl -e "alarm 60; exec @ARGV" defaults read /tmp/snapdef k']: [])]) : []),
  ...mark('treeB', [tree('/tmp/t')]), 'mkdir /tmp/u; tar xzf /tmp/t/z.tgz -C /tmp/u; rm -rf /tmp/t/z; mv /tmp/u/z /tmp/t/z; rmdir /tmp/u', ...mark('treeC', [tree('/tmp/t')]),
  'for i in $(seq 1 300); do grep -q done /tmp/bg.txt && break; sleep 1; done; sync; sleep 1; sync', ...mark('bg', ['shasum < /tmp/bg.txt']), 'sleep 35', say('later'), ...mark('ps', ['ps -o pid=,time= -p $$; ps ax | wc -l; uuidgen; echo $RANDOM; openssl rand -hex 8'])];

try {
  const base = at('a.img'); clone(img, base);
  // --- the reference
  clone(base, at('r.img'));
  const ref = await run('reference', [...A, ...B], at('r.img'), ['--boot']);
  fs.rmSync(at('r.img'));
  check(/injected/.test(ref.out) && part(ref.out, 'ps') !== null, 'reference: the whole script ran');
  // --- the save, and two resumes of it
  const sv = await run('save', A, base, ['--boot', '--snapshot-save', at('s')]);
  const size = fs.existsSync(at('s')) ? fs.statSync(at('s')).size : 0;
  check(size > 0, `saved: ${(size / 2 ** 20).toFixed(0)} MiB`);
  await new Promise((r) => setTimeout(r, 20000));
  // the first thing a running process draws after a resume: two resumes with the clock moved must differ; two without it (the control:
  // what the generators do if nobody tells them) are said
  const first = [];
  for (const [n, env] of [['a', {}], ['b', {}], ['c', { XNU_SNAPSHOT_NOCLOCK: '1' }], ['d', { XNU_SNAPSHOT_NOCLOCK: '1' }]]) {
    if (noclock && n < 'c') { first.push(null); continue; }
    first.push(probeOf((await run(`draw-${n}`, [say('draw')], at('c1.img'), ['--snapshot-load', at('s')], env)).out, 'draw'));
  }
  console.log(`     first draws: ${first.map((f) => f && `${f.r4}/${f.r16.slice(0, 8)} (${f.abs} ms)`).join(', ')}`);
  console.log(`     control: without the clock two resumes draw ${first[2]?.r4 === first[3]?.r4 ? 'the SAME' : 'different'} numbers`);
  if (!noclock) check(first[0] && first[1] && first[0].r4 !== first[1].r4 && first[0].r16 !== first[1].r16, 'a running process\'s first random numbers after a resume differ between two resumes');
  const r1 = await run('resume1', B, at('c1.img'), ['--snapshot-load', at('s')], { XNU_SNAPSHOT_CHECK: '1' });
  check(/frozen again: identical/.test(r1.out), 'resumed and frozen again before it runs: memory, registers, JIT modules identical');
  const r2 = await run('resume2', B, at('c2.img'), ['--snapshot-load', at('s')]);
  if (!mu) check(part(sv.out, 'suiteA') === part(ref.out, 'suiteA'), 'part A, the suites\' answers: as the reference');
  for (const [n, r] of [['resume 1', r1], ['resume 2', r2]] as const) {
    for (const p of ['B', 'bg']) { const x = part(r.out, p); check(x !== null && x === part(ref.out, p), `${n}: ${p} as the reference${x === part(ref.out, p) ? '' : `: ${JSON.stringify(x)?.slice(0, 300)} against ${JSON.stringify(part(ref.out, p))?.slice(0, 300)}`}`); }
    const sum = (o, p) => part(o, p)?.match(/[0-9a-f]{40}/)?.[0] ?? null;
    check(sum(sv.out, 'treeA') && sum(r.out, 'treeB') === sum(sv.out, 'treeA') && sum(r.out, 'treeC') === sum(sv.out, 'treeA'), `${n}: files before = after`);
    const b = probeOf(sv.out, 'before'), a = probeOf(r.out, 'after'), l = probeOf(r.out, 'later');
    if (!b || !a || !l) { check(false, `${n}: the probe answered`); continue; }
    const d = (x, y, k) => Number(y[k]) - Number(x[k]);
    console.log(`     before ${JSON.stringify(b)}\n     after  ${JSON.stringify(a)}\n     later  ${JSON.stringify(l)}`);
    check(a.back === '0' && l.back === '0', `${n}: no clock went back`);
    check(a.map === '0' && a.mem === '0' && l.map === '0' && l.mem === '0', `${n}: the probe's memory and mapping`);
    if (!noclock) check(d(b, a, 'abs') >= 0 && d(b, a, 'wall') - d(b, a, 'abs') > 15000, `${n}: mach_absolute_time stood still over the gap (${d(b, a, 'abs')} ms), the calendar did not (${d(b, a, 'wall')} ms)`);
    if (!noclock) check(Math.abs((d(b, a, 'cont') - d(b, a, 'abs')) - (d(b, a, 'wall') - d(b, a, 'abs'))) < 1500, `${n}: continuous time moved with the calendar`);
    check(l.rel === '1' && l.at === '1', `${n}: the one-shot timers fired once`);
    check(Math.abs(d(a, l, 'ticks') * 250 - d(a, l, 'abs')) < 3000, `${n}: the periodic timer kept its rate (${d(a, l, 'ticks')} ticks in ${d(a, l, 'abs')} ms)`);
    // multi-user: what the guest answers, not the reference's text (its daemons differ between boots; `defaults` hangs on cfprefsd in references too: shown, not checked)
    const netOk = (x) => /\n2\n/.test(x) && /\nnc 0\n/.test(x) && /HTTP 301/.test(x) && (!mu || [/by name 200/, /\n10\.0\.2\.15\n/, /nameserver\[0\] : 10\.0\.2\.3/, /launchctl-ok/, /uid=0\(root\)/].every((re) => re.test(x)));
    if (useNet) { const x = part(r.out, 'net') ?? ''; check(netOk(x) && (mu || x === part(ref.out, 'net')), `${n}: the network after it: ${JSON.stringify(x)}`); }
    if (useNet) check(b.tcp === 'open' && l.tcp === 'reset', `${n}: the TCP connection: ${b.tcp} -> ${l.tcp}`);
  }
  const x = probeOf(r1.out, 'after'), y = probeOf(r2.out, 'after'), z = probeOf(sv.out, 'before');
  if (!noclock) check(x && y && x.r16 !== y.r16 && x.r4 !== y.r4 && x.r16 !== z.r16, `a running process's random numbers differ between two resumes (${x?.r4} ${y?.r4})`);
  const u = (r) => (part(r.out, 'ps') ?? '').match(/[0-9A-F]{8}-[0-9A-F-]{27}/)?.[0];
  check(u(r1) && u(r1) !== u(r2), 'new processes\' uuids differ');
  console.log(`     ps: ${JSON.stringify(part(r1.out, 'ps'))}`);
  // --- refusals
  const bad = await run('refused', ['true'], at('c1.img'), ['--snapshot-load', at('s')], { XNU_DRAM_MIB: '2048' });
  check(bad.code === 2 && /refused: another machine \(dramMiB/.test(bad.out), 'other RAM: refused');
  if (cpus > 1) {
    const other = await run('refused-cpus', ['true'], at('c1.img'), ['--snapshot-load', at('s')], { XNU_CPUS: String(cpus === 2 ? 4 : 2) });
    check(other.code === 2 && /refused: .*cpus: saved/.test(other.out), `${cpus === 2 ? 4 : 2} CPUs instead of ${cpus}: refused`);
  }
  // --- a resumed machine that just stopped: its disk is as after a power cut
  const pc = await run('power-cut', ['tail -1 /tmp/bg.txt; ls /tmp/t/z | wc -l; fsck_hfs -n -f /dev/rwd0 2>&1 | tail -5; echo booted-after'], at('c1.img'), ['--boot']);
  check(/\nbooted-after/.test(pc.out) && /\ndone\n/.test(pc.out) && /appears to be OK/.test(pc.out), 'the disk of a stopped resumed machine boots (journal replayed), the files are there');
  fs.rmSync(at('c1.img')); 
  // --- cycles, on the disk itself
  let cur = at('c2.img'), prev = null;
  await run('first', ['rm -f /tmp/cyc'], cur, ['--boot', '--snapshot-load', at('s'), '--snapshot-save', at('i'), '--snapshot-inplace']);
  const rnd = new Set();
  for (let n = 1; n <= cycles; n++) {
    const r = await run(`cycle${n}`, [`echo cycle ${n} >> /tmp/cyc; cp /tmp/t/z.tgz /tmp/cp$((${n} % 3)).tgz; sync`, say('c' + n)], cur, ['--snapshot-load', at('i'), '--snapshot-save', at('i'), '--snapshot-inplace']);
    const p = probeOf(r.out, 'c' + n);
    if (!p || p.back !== '0' || p.map !== '0' || p.mem !== '0' || (!noclock && rnd.has(p.r16)) || !/resumed/.test(r.out)) { check(false, `cycle ${n}: ${JSON.stringify(p)}`); break; }
    rnd.add(p.r16 + n); prev = p;
  }
  check(rnd.size === cycles, `${rnd.size} of ${cycles} cycles of resume and save`);
  const end = await run('end', ['wc -l < /tmp/cyc', tree('/tmp/t'), 'shasum /tmp/cp*.tgz /tmp/t/z.tgz', 'sync; halt'], cur, ['--snapshot-load', at('i')]);
  check(new RegExp(`\\n\\s*${cycles}\\n`).test(end.out), 'every cycle wrote its line');
  // --- SIGKILL at random moments of a resume, its work and its save (a machine of its own: shell state goes with a normal boot)
  if (kills) {
    const kd = at('k.img'), args = ['--boot', '--snapshot-load', at('k'), '--snapshot-save', at('k'), '--snapshot-inplace'];
    clone(base, kd);
    let resumed = 0, booted = 0, done = 0;
    await run('kill0', ['mount -uw /', 'mkdir -p /tmp; echo 0 > /tmp/kill; sync; sleep 1'], kd, args);
    for (let n = 1; n <= kills; n++) {
      const x = await run(`killed${n}`, [`mount -uw /; echo ${n} >> /tmp/kill; cp -R /usr/share/zoneinfo/America /tmp/k${n}; sync`, 'echo worked'], kd, args, {}, 300 + Math.random() * 5500);   // (a whole one takes 6 s)
      if (x.code !== null) { done++; n--; if (done > 5 * kills) throw new Error('the runs end before the kills'); continue; }   // ended before the kill: not one
      const r = await run(`after${n}`, ['mount -uw / 2>/dev/null; head -1 /tmp/kill; echo alive; sync'], kd, args);
      const ok = /\nalive\n/.test(r.out) && /\n0\n/.test(r.out);
      if (/resumed/.test(r.out)) resumed++; else booted++;
      if (!ok) { check(false, `kill ${n}: ${r.out.slice(-600)}`); break; }
    }
    check(resumed + booted === kills, `${kills} SIGKILLs (${done} runs ended before theirs and are not counted): ${resumed} resumed afterwards, ${booted} booted normally`);
    const e = await run('killend', ['sync; halt'], kd, args.slice(0, 3));
    const kf = fsckOf(kd);
    check(/appears to be OK/.test(kf), `halted after the kills: fsck_hfs: ${kf.trim().split('\n').at(-1)}`);
    fs.rmSync(kd);
  }
  const fsck = fsckOf(cur);
  check(/appears to be OK/.test(fsck), `halted after the cycles: fsck_hfs on this Mac: ${fsck.trim().split('\n').at(-1)}`);
  check(!fs.existsSync(at('i')), 'the snapshot was used up');
  const stale = await run('stale', ['echo booted-normally'], cur, ['--boot', '--snapshot-load', at('i')]);
  check(/refused/.test(stale.out) && /\nbooted-normally/.test(stale.out), 'no snapshot any more: a normal boot');
} catch (e) { check(false, e.stack); }
console.log(failures ? `${failures} FAILED` : 'all passed');
if (has('--keep') || failures) console.log(`logs in ${tmp}`);
if (failures) { for (const f of fs.readdirSync(tmp)) if (!f.endsWith('.log')) fs.rmSync(at(f), { recursive: true, force: true }); args.push('--keep'); }
process.exit(failures ? 1 : 0);
