// What launchd's dirs_cleaner needs of the root volume, in a single-user boot: it must empty /var/run and /tmp (a second boot of a
// disk otherwise finds the last boot's com.apple.logind.didRunThisBoot and starts no loginwindow), through getattrlist with the data
// protection class and renamex_np(RENAME_SWAP) (patches/hfs/0001); and the swap's cases (tests/darwin/probes/fsmatrix.c).
//   node tests/fs/dirs-cleaner.test.ts BUILD_DIR [--kernel FILE] [--dram MiB] [--disk IMG]
// Boots BUILD_DIR/xnu.wasm (or --kernel, e.g. xnu32.wasm with kwemu32.wasm next to it) on a clone of work/macos-cli.img.
// Before the patch: "dc_reset: /tmp: Invalid argument", nothing cleared. macOS, Node 24. Exit 0 pass, 1 fail, 2 could not test.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2), opt = (n, d) => { const i = args.indexOf(n); return i < 0 ? d : args[i + 1]; };
const build = args[0];
if (!build || build.startsWith('--')) { console.error('usage: dirs-cleaner.test.ts BUILD_DIR [--kernel FILE] [--dram MiB] [--disk IMG]'); process.exit(2); }
if (process.platform !== 'darwin') { console.error('dirs-cleaner.test: needs macOS (cc, cp -c)'); process.exit(2); }
const kernel = path.join(build, opt('--kernel', 'xnu.wasm')), dram = Number(opt('--dram', 1024));
const disk = opt('--disk', path.join(root, 'work/macos-cli.img'));
const kwemu = process.env.KWEMU_WASM ?? path.join(build, path.basename(kernel) === 'xnu32.wasm' ? 'kwemu32.wasm' : 'kwemu.wasm');
for (const f of [kernel, kwemu, disk]) if (!fs.existsSync(f)) { console.error(`dirs-cleaner.test: no ${f}`); process.exit(2); }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dirs-cleaner-'));
const done = (code, msg) => { fs.rmSync(tmp, { recursive: true, force: true }); console.log(msg); process.exit(code); };
const at = path.join(tmp, 'inj/usr/local/bin'); fs.mkdirSync(at, { recursive: true });
execFileSync('cc', ['-w', '-arch', 'arm64e', '-o', path.join(at, 'fsmatrix'), path.join(root, 'tests/darwin/probes/fsmatrix.c')]);
const tgz = execFileSync('tar', ['--no-mac-metadata', '-czf', '-', '-C', path.join(tmp, 'inj'), 'usr']).toString('base64').match(/.{1,76}/g);
const input = ['mount -uw /', 'rm -f /tmp/k.b64', ...tgz.map((l) => `echo ${l} >> /tmp/k.b64`),
  'base64 -D -i /tmp/k.b64 | tar -xzf - -C / && echo injected', 'echo a > /private/var/run/com.apple.logind.didRunThisBoot; mkdir -p /private/var/run/d; echo t > /tmp/t',
  '/usr/libexec/dirs_cleaner /tmp /var/run; echo "DC-EXIT $? run $(ls -A /private/var/run | wc -l) tmp $(ls -A /tmp | wc -l) mode $(stat -f %Mp%Lp /tmp)"',
  'mkdir -p /private/fsm; /usr/local/bin/fsmatrix /private/fsm; echo FM-EXIT $?', 'echo KM-END', ''];
fs.writeFileSync(path.join(tmp, 'in'), input.join('\n'));
const img = path.join(tmp, 'disk.img');
execFileSync('cp', ['-c', disk, img]);
const t0 = Date.now();
const r = spawnSync(process.execPath, [path.join(root, 'tools/xnu-node/run.ts'), kernel, '--boot', '--disk', img, '--input', path.join(tmp, 'in')],
  { env: { XNU_TIMEOUT: '300', ...process.env, KWEMU_WASM: kwemu, XNU_DRAM_MIB: String(dram), XNU_BOOTARGS: opt('--bootargs', '-s') }, encoding: 'latin1', maxBuffer: 1 << 28 });
const out = (r.stdout + r.stderr).replace(/\r/g, '');
if (process.env.DIRS_CLEANER_LOG) fs.writeFileSync(process.env.DIRS_CLEANER_LOG, out);
if (/panic\(|Kernel trap|XNU trap/.test(out)) done(1, `FAIL: the kernel panicked:\n${out.split('\n').filter((l) => /panic\(|trap/.test(l)).slice(0, 3).join('\n')}`);
const dc = out.match(/^DC-EXIT (\d+) run +(\d+) tmp +(\d+) mode (\d+)/m);
if (!dc) done(2, `could not test; the end of the log:\n${out.slice(-600)}`);
const why = [];
if (dc[1] !== '0' || dc[2] !== '0' || dc[3] !== '0' || dc[4] !== '1777') why.push(`dirs_cleaner: ${dc[0]}${(out.match(/^dc_reset.*$/m) ?? [''])[0] && ` (${out.match(/^dc_reset.*$/m)[0]})`}`);
const want = { 'rename SWAP files': '0 errno 0', 'rename SWAP directories': '0 errno 0', 'rename SWAP file and directory': '0 errno 0', 'rename SWAP across directories': '0 errno 0',
  'rename SWAP subdirectory with a file': '0 errno 0', 'rename SWAP with an ancestor': '-1 errno 22', 'rename SWAP with an ancestor, reversed': '-1 errno 22', 'rename SWAP with a far ancestor': '-1 errno 22',
  'rename SWAP with a far ancestor, reversed': '-1 errno 22', 'rename SWAP, target missing': '-1 errno 2', 'rename SWAP, source missing': '-1 errno 2', 'rename SWAP with itself': '0 errno 0',
  'rename SWAP, one is a hard link': '-1 errno 45' /* a Mac's APFS: 0 */, 'rename SWAP, a symlink and a file': '0 errno 0', 'rename SWAP with a 255-character name': '0 errno 0', 'rename SWAP, one immutable': '-1 errno 1',
  'xattr followed its file through a swap': '1 errno 0' };
for (const [k, v] of Object.entries(want)) { const l = out.split('\n').find((x) => x.startsWith(k.padEnd(44) + ' ')); if (!l || l.slice(44).trim() !== v) why.push(`${k}: ${l ? l.slice(44).trim() : 'no line'}, want ${v}`); }
if (!/^swap 200 pairs: 200 swapped, 0 wrong/m.test(out) || !/entries in the directory 204/.test(out)) why.push('the 200 pairs');
console.log(`${dc[0]}; ${Object.keys(want).length} swap cases; RAM ${dram}; ${Math.round((Date.now() - t0) / 1000)} s`);
done(why.length ? 1 : 0, why.length ? `FAIL: ${why.join('; ')}` : 'PASS');
