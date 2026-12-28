// IOSurface memory in the guest: how much of the kernel's shared data range surfaces can use, that all of it
// comes back, and that no two overlap (tests/darwin/probes/surfstress.c in a single-user boot).
//   node tests/memory/surfaces.test.ts BUILD_DIR [--kernel FILE] [--dram MiB] [--cap MiB] [--min MiB] [--rounds N] [--disk IMG]
// Boots BUILD_DIR/xnu.wasm (or --kernel, e.g. xnu32.wasm with kwemu32.wasm next to it) on a clone of work/macos-cli.img.
// --cap: the most to hold at once (default: 40 % of the guest's RAM; surfaces are wired); --min: what every round must
// reach (default: 85 % of the smaller of the cap and the range). Before 2026-11-30 a 2 GiB guest held 195 MiB of a
// 330 MiB range: guard-object slots and chunks for data allocations above a page (patches/xnu/0108).
// Checks: every round reaches --min, rounds do not shrink (nothing leaks), every other one freed is refilled (where the cap ended the round), every surface still holds
// what was written, no panic. macOS, Node 24. Exit 0 pass, 1 fail, 2 could not test.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2), opt = (n, d) => { const i = args.indexOf(n); return i < 0 ? d : args[i + 1]; };
const build = args[0];
if (!build || build.startsWith('--')) { console.error('usage: surfaces.test.ts BUILD_DIR [--kernel FILE] [--dram MiB] [--cap MiB] [--min MiB] [--rounds N] [--disk IMG]'); process.exit(2); }
if (process.platform !== 'darwin') { console.error('surfaces.test: needs macOS (cc, cp -c)'); process.exit(2); }
const kernel = path.join(build, opt('--kernel', 'xnu.wasm')), dram = Number(opt('--dram', 1024)), rounds = Number(opt('--rounds', 6));
const disk = opt('--disk', path.join(root, 'work/macos-cli.img'));
const kwemu = process.env.KWEMU_WASM ?? path.join(build, path.basename(kernel) === 'xnu32.wasm' ? 'kwemu32.wasm' : 'kwemu.wasm');
for (const f of [kernel, kwemu, disk]) if (!fs.existsSync(f)) { console.error(`surfaces.test: no ${f}`); process.exit(2); }
const cap = Number(opt('--cap', Math.floor(dram * 0.4)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'surfaces-'));
const done = (code, msg) => { fs.rmSync(tmp, { recursive: true, force: true }); console.log(msg); process.exit(code); };
const at = path.join(tmp, 'inj/usr/local/bin'); fs.mkdirSync(at, { recursive: true });
execFileSync('cc', ['-O1', '-arch', 'arm64', '-o', path.join(at, 'surfstress'), path.join(root, 'tests/darwin/probes/surfstress.c'), '-framework', 'CoreFoundation', '-framework', 'IOSurface']);
const tgz = execFileSync('tar', ['--no-mac-metadata', '-czf', '-', '-C', path.join(tmp, 'inj'), 'usr']).toString('base64').match(/.{1,76}/g);
const input = ['mount -uw /', 'rm -f /tmp/s.b64', ...tgz.map((l) => `echo ${l} >> /tmp/s.b64`),
  'base64 -D -i /tmp/s.b64 | tar -xzf - -C / && echo injected', `/usr/local/bin/surfstress ${rounds} ${cap}; echo SS-EXIT $?`, 'echo SS-END', ''];
fs.writeFileSync(path.join(tmp, 'in'), input.join('\n'));
const img = path.join(tmp, 'disk.img');
execFileSync('cp', ['-c', disk, img]);
const t0 = Date.now();
const r = spawnSync(process.execPath, [path.join(root, 'tools/xnu-node/run.ts'), kernel, '--boot', '--disk', img, '--input', path.join(tmp, 'in')],
  { env: { XNU_TIMEOUT: '600', ...process.env, KWEMU_WASM: kwemu, XNU_DRAM_MIB: String(dram), XNU_BOOTARGS: opt('--bootargs', '-s') }, encoding: 'latin1', maxBuffer: 1 << 28 });
const out = (r.stdout + r.stderr).replace(/\r/g, '');
if (process.env.SURFACES_LOG) fs.writeFileSync(process.env.SURFACES_LOG, out);
const claim = (n) => Number((out.match(new RegExp(`${n}\\s*: 0x\\w+ - 0x\\w+ \\((\\d+)M\\)`)) ?? [])[1] ?? 0);
const shared = claim('kmem_data_shared_range');
const rows = [...out.matchAll(/^SS round (\d+): (\d+) surfaces, (\d+) MiB, smallest failure (\d+) bytes, refilled (-?\d+), (\d+) wrong/gm)].map((m) => m.slice(1).map(Number));
console.log(`shared range ${shared} MiB, private ${claim('kmem_data_private_range')}, pointer ${claim('kmem_ptr_range_0')} x3; RAM ${dram}, cap ${cap} MiB; ${Math.round((Date.now() - t0) / 1000)} s`);
for (const x of rows) console.log(`  round ${x[0]}: ${x[1]} surfaces, ${x[2]} MiB held, smallest failure ${x[3]}, refilled ${x[4]}, wrong ${x[5]}`);
const min = Number(opt('--min', Math.max(1, Math.floor(Math.min(cap, shared) * 0.85))));
if (/panic\(|Kernel trap|XNU trap/.test(out)) done(1, `FAIL: the kernel panicked:\n${out.split('\n').filter((l) => /panic\(|trap/.test(l)).slice(0, 3).join('\n')}`);
if (!shared || rows.length === 0) done(2, `could not test: ${rows.length} rounds, shared range ${shared}; the end of the log:\n${out.slice(-600)}`);
const why = [];
if (rows.length !== rounds) why.push(`${rows.length} of ${rounds} rounds`);
const low = rows.filter((x) => x[2] < min); if (low.length) why.push(`${low.length} rounds held less than ${min} MiB`);
const wrong = rows.filter((x) => x[5]); if (wrong.length) why.push(`${wrong.length} rounds with a surface that lost its contents`);
// the first round may find the range as the boot left it; later ones must not shrink
for (let i = 2; i < rows.length; i++) if (rows[i][2] < rows[i - 1][2] * 0.97 && rows[i][2] < rows[0][2] * 0.97) why.push(`round ${i} held ${rows[i][2]} MiB, round ${i - 1} ${rows[i - 1][2]}`);
// (a range filled to the last page can lose a freed hole to some small allocation first: checked where the cap stopped the round)
const holes = rows.filter((x) => x[0] % 2 && x[3] === 0 && x[4] !== Math.ceil(x[1] / 2)); if (holes.length) why.push(`${holes.length} rounds could not refill the holes of every second surface (${holes[0][4]} of ${Math.ceil(holes[0][1] / 2)})`);
if (!/SS ok/.test(out)) why.push('the probe did not say ok');
done(why.length ? 1 : 0, why.length ? `FAIL: ${why.join('; ')}` : `PASS: every round held at least ${min} MiB of ${shared}`);
