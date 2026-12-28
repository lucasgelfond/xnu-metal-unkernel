// The kernel's read-only data must still be the linked image after a boot:
// wasm has no read-only memory, so a stray write (kwemu's stack once lay over
// it, tools/xnu-link/kwemu_layout.py) changes string literals silently.
//   node tests/memory/rodata.test.ts BUILD_DIR [--disk IMG] [--input FILE] [--bootargs ARGS]
// Boots BUILD_DIR/xnu.wasm (default: single-user, work/macos-cli.img read-only), takes
// run.mjs's snapshot after the last input line and compares segment ".rodata".
// KWEMU_WASM names another kwemu. It sees what this boot wrote (a stack goes as deep as the boot takes it) and
// .rodata only; kwemu_layout.py is the check that does not depend on a boot. macOS, Node 24. Exit 0 equal, 1 changed (the ranges are listed), 2 could not test.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2), opt = (n, d) => { const i = args.indexOf(n); return i < 0 ? d : args[i + 1]; };
const build = args[0];
if (!build || build.startsWith('--')) { console.error('usage: rodata.test.ts BUILD_DIR [--disk IMG] [--input FILE] [--bootargs ARGS]'); process.exit(2); }
const disk = opt('--disk', path.join(root, 'work/macos-cli.img'));
if (process.platform !== 'darwin') { console.error('rodata.test: needs macOS (run.mjs snapshots clone the disk with cp -c)'); process.exit(2); }
for (const f of [path.join(build, 'xnu.wasm'), process.env.KWEMU_WASM ?? path.join(build, 'kwemu.wasm'), disk]) if (!fs.existsSync(f)) { console.error(`rodata.test: no ${f}`); process.exit(2); }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rodata-'));
const done = (code, msg) => { fs.rmSync(tmp, { recursive: true, force: true }); console.log(msg); process.exit(code); };
const snap = path.join(tmp, 's'), input = opt('--input', path.join(tmp, 'in'));
if (!args.includes('--input')) fs.writeFileSync(input, 'ls /; sw_vers; perl -e "print 1"\necho rodata-ready\n');
const r = spawnSync(process.execPath, [path.join(root, 'tools/xnu-node/run.ts'), path.join(build, 'xnu.wasm'), '--boot', '--disk', disk,
  '--input', input, '--snapshot-save', snap], { env: { XNU_DISK_RO: '1', XNU_TIMEOUT: '600', ...process.env, XNU_BOOTARGS: opt('--bootargs', '-s') }, encoding: 'latin1', maxBuffer: 1 << 28 });
if (!fs.existsSync(snap)) done(2, `no snapshot; run.mjs said:\n${(r.stdout + r.stderr).slice(-800)}`);
// the module's data segments (passive ones have no address)
const w = fs.readFileSync(path.join(build, 'xnu.wasm'));
let i = 8;
const leb = (s?: boolean) => { let v = 0n, sh = 0n, x; do { x = w[i++]; v |= BigInt(x & 127) << sh; sh += 7n; } while (x & 128); return Number(s && x & 64 ? v - (1n << sh) : v); };
const segs = [];
while (i < w.length) {
  const id = w[i++], size = leb(), end = i + size;
  if (id === 11) for (let n = leb(); n; n--) { const f = leb(); let a = -1; if (f !== 1) { if (f === 2) leb(); i++; a = leb(true); i++; } const l = leb(); segs.push([a, i, l]); i += l; }
  i = end;
}
const [base, off, len] = segs.find(([a]) => a === 0x4000) ?? done(2, 'no data segment at 0x4000');   // .rodata: the linker puts it first
const b = fs.readFileSync(snap), hl = b.readUInt32LE(b.length - 36), h = JSON.parse(b.subarray(b.length - 36 - hl, b.length - 36) as any), mem = Buffer.alloc(base + len);   // (tools/xnu-node/snapshot.ts's format)
let p = 8;
for (const [z, ...runs] of h.mem) {
  const d = runs.some((o, k) => k % 2 === 0 && o < mem.length) ? zlib.zstdDecompressSync(b.subarray(p, p + z)) : null;
  for (let k = 0, at = 0; d && k < runs.length; at += runs[k + 1], k += 2) if (runs[k] < mem.length) d.copy(mem, runs[k], at, at + Math.min(runs[k + 1], mem.length - runs[k]));
  p += z;
}
const ranges = [];
for (let k = 0; k < len; k++) if (mem[base + k] !== w[off + k]) { const l = ranges.at(-1); if (l && base + k - l[1] <= 32) l[1] = base + k; else ranges.push([base + k, base + k]); }
for (const [s, e] of ranges.slice(0, 20)) console.log(`  changed 0x${s.toString(16)}..0x${(e + 1).toString(16)}  was ${JSON.stringify(w.subarray(off + s - base, off + s - base + 40).toString('latin1'))}`);
done(ranges.length ? 1 : 0, ranges.length ? `FAIL: ${ranges.length} changed ranges in the kernel's read-only data (0x${base.toString(16)}, ${len} bytes)` : `PASS: read-only data unchanged (0x${base.toString(16)}, ${len} bytes)`);
