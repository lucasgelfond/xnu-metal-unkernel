// SPDX-License-Identifier: GPL-2.0-or-later
// run.ts HARNESS.wasm ELF REC|- [args]: the kwemu harness with ahead-of-time code for what REC (record.ts) says ran.
// AOT=flags (aot.zig F; number), NOAOT=1, NOJIT=1, DUMP=file (the module), STATS=1
import fs from 'node:fs';
import { load, spec, pack } from './rec.ts';
const [hp, elf, recf, ...args] = process.argv.slice(2);
const { createJitHost } = await import(process.env.JITHOST ?? new URL('../../work/kwemu-aot/test/kwemu-jit-host.mjs', import.meta.url).href);
const jit = createJitHost({ available: !process.env.NOJIT, mem32: !!process.env.MEM32 });
let mem, ex; const dec = new TextDecoder();
const env = {
  host_write: (fd, p, l) => { (fd === 2 ? process.stderr : process.stdout).write(dec.decode(new Uint8Array(mem.buffer, Number(p), Number(l)))); },
  host_now_ns: () => Number(process.hrtime.bigint()),
};
const inst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(hp)), { unkernel: jit.imports, env });
ex = inst.exports; mem = ex.memory; jit.attach(ex);
const image = fs.readFileSync(elf), ab = new TextEncoder().encode([elf, ...args].join('\0') + '\0');
const at = (image.length + ab.length + 7) & ~7;
const sp = recf !== '-' && !process.env.NOAOT ? pack(spec(load(recf), Number(new DataView(image.buffer, image.byteOffset).getBigUint64(24, true)))) : null;
const ptr = Number(ex.kwh_buf(BigInt(at + (sp ? sp.byteLength : 0))));
new Uint8Array(mem.buffer, ptr).set(image); new Uint8Array(mem.buffer, ptr + image.length).set(ab);
if (sp) { new BigUint64Array(mem.buffer, ptr + at, sp.length).set(sp); ex.kwh_aot_flags(Number(process.env.AOT ?? 0)); }
const st = ex.kwh_run(BigInt(image.length), BigInt(ab.length), 1 | (sp ? 32 : 0) | (process.env.FLAT ? 64 : 0) | (process.env.REF ? 4 : 0) | (process.env.COUNTER ? 8 : 0));
if (jit.stats.aot) { console.error(`[aot] module ${jit.stats.aot.moduleMs.toFixed(1)} ms, instance ${jit.stats.aot.instanceMs.toFixed(1)} ms`); if (process.env.DUMP) fs.writeFileSync(process.env.DUMP, jit.stats.aot.bytes); }
if (jit.stats.errors.length) console.error(jit.stats.errors.slice(0, 3));
console.error(`status ${st} compiles ${jit.stats.compiles} bytes ${jit.stats.bytes}`);
