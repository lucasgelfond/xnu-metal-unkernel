// Memory the kernel reaches through a mapping it would fault in on a Mac (no MMU here: patches/xnu/0109), as user space sees it,
// in a single-user boot: Skywalk's arenas (tests/darwin/probes/skychan.c: what a user pipe's channels show, data through them),
// out-of-line Mach messages (oolmsg.c: every byte, by copy option and size), IOKit's out-of-line arguments (oolprobe.c).
//   node tests/memory/kernel-maps.test.ts BUILD_DIR [--kernel FILE] [--dram MiB] [--disk IMG]
// Boots BUILD_DIR/xnu.wasm (or --kernel, e.g. xnu32.wasm with kwemu32.wasm next to it) on a clone of work/macos-cli.img.
// Before 0109: csm_ver 0 and os_channel_create aborts, 5 of 32 messages wrong, dictionaries above 32 KiB refused.
// macOS, Node 24. Exit 0 pass, 1 fail, 2 could not test.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2), opt = (n, d) => { const i = args.indexOf(n); return i < 0 ? d : args[i + 1]; };
const build = args[0];
if (!build || build.startsWith('--')) { console.error('usage: kernel-maps.test.ts BUILD_DIR [--kernel FILE] [--dram MiB] [--disk IMG]'); process.exit(2); }
if (process.platform !== 'darwin') { console.error('kernel-maps.test: needs macOS (cc, cp -c)'); process.exit(2); }
const kernel = path.join(build, opt('--kernel', 'xnu.wasm')), dram = Number(opt('--dram', 1024));
const disk = opt('--disk', path.join(root, 'work/macos-cli.img'));
const kwemu = process.env.KWEMU_WASM ?? path.join(build, path.basename(kernel) === 'xnu32.wasm' ? 'kwemu32.wasm' : 'kwemu.wasm');
for (const f of [kernel, kwemu, disk]) if (!fs.existsSync(f)) { console.error(`kernel-maps.test: no ${f}`); process.exit(2); }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-maps-'));
const done = (code, msg) => { fs.rmSync(tmp, { recursive: true, force: true }); console.log(msg); process.exit(code); };
const at = path.join(tmp, 'inj/usr/local/bin'); fs.mkdirSync(at, { recursive: true });
for (const [n, ...l] of [['skychan'], ['oolmsg'], ['oolprobe', '-framework', 'IOKit', '-framework', 'CoreFoundation']])
  execFileSync('cc', ['-w', '-arch', 'arm64e', '-o', path.join(at, n), path.join(root, `tests/darwin/probes/${n}.c`), ...l]);
const tgz = execFileSync('tar', ['--no-mac-metadata', '-czf', '-', '-C', path.join(tmp, 'inj'), 'usr']).toString('base64').match(/.{1,76}/g);
const input = ['mount -uw /', 'rm -f /tmp/k.b64', ...tgz.map((l) => `echo ${l} >> /tmp/k.b64`),
  'base64 -D -i /tmp/k.b64 | tar -xzf - -C / && echo injected', '/usr/local/bin/oolmsg', '/usr/local/bin/oolprobe', '/usr/local/bin/skychan; echo KM-EXIT $?', 'echo KM-END', ''];
fs.writeFileSync(path.join(tmp, 'in'), input.join('\n'));
const img = path.join(tmp, 'disk.img');
execFileSync('cp', ['-c', disk, img]);
const t0 = Date.now();
const r = spawnSync(process.execPath, [path.join(root, 'tools/xnu-node/run.ts'), kernel, '--boot', '--disk', img, '--input', path.join(tmp, 'in')],
  { env: { XNU_TIMEOUT: '300', ...process.env, KWEMU_WASM: kwemu, XNU_DRAM_MIB: String(dram), XNU_BOOTARGS: opt('--bootargs', '-s') }, encoding: 'latin1', maxBuffer: 1 << 28 });
const out = (r.stdout + r.stderr).replace(/\r/g, '');
if (process.env.KERNEL_MAPS_LOG) fs.writeFileSync(process.env.KERNEL_MAPS_LOG, out);
if (/panic\(|Kernel trap|XNU trap/.test(out)) done(1, `FAIL: the kernel panicked:\n${out.split('\n').filter((l) => /panic\(|trap/.test(l)).slice(0, 3).join('\n')}`);
const msg = out.match(/^oolmsg: (\d+) of (\d+) cases bad/m);
const ool = [...out.matchAll(/^ool +(\d+) KiB: kr 0x(\w+) services (\d+)/gm)], schema = [...out.matchAll(/csm_ver (\d+) \(want (\d+)\)/g)];
const moved = [...out.matchAll(/^transfer: sent (\d+) received (\d+) slots, (\d+) KiB, bad (\d+)/gm)].map((m) => m.slice(1).map(Number));
if (!msg && !ool.length && !schema.length) done(2, `could not test; the end of the log:\n${out.slice(-600)}`);
const why = [];
if (!msg || msg[1] !== '0') why.push(`Mach messages: ${msg ? msg[0] : 'no result'}`);
const refused = ool.filter((m) => m[2] !== '0' || m[3] !== '1');
if (ool.length !== 16 || refused.length) why.push(`IOKit out-of-line: ${ool.length} of 16, ${refused.length} refused (${refused[0]?.[0] ?? ''})`);
if (schema.length !== 6 || schema.some((m) => m[1] !== m[2])) why.push(`channel schema: ${schema.length} of 6, versions ${schema.map((m) => m[1]).join(' ')}`);
if (moved.length !== 3 || moved.some(([s, g, , b]) => b || s !== g || s === 0)) why.push(`channel data: ${JSON.stringify(moved)}`);
console.log(`messages ${msg?.[0] ?? '-'}; ${ool.length} dictionaries; schema ${schema.map((m) => m[1]).join(' ')}; moved ${moved.map((m) => `${m[2]} KiB`).join(', ')}; RAM ${dram}; ${Math.round((Date.now() - t0) / 1000)} s`);
if (why.length) console.log(out.split('\n').filter((l) => /^(\[nexus|port \d|transfer|register|instance|skychan|oolmsg|xnu-wasm: (crash|unimpl: kernel map))/.test(l)).join('\n'));
done(why.length ? 1 : 0, why.length ? `FAIL: ${why.join('; ')}` : 'PASS');
