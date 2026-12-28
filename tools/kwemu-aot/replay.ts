// SPDX-License-Identifier: GPL-2.0-or-later
// replay.ts HARNESS.wasm TRACE [SPEC]: replay in Node. NOJIT=1, REF=1, MEM32=1, AOT=flags, REPEAT=n (the same instance, warm)
import fs from 'node:fs'; import { replay } from './replay-core.ts';
const [hp, tf, sf] = process.argv.slice(2);
const { createJitHost } = await import(process.env.JITHOST ?? new URL('../../work/kwemu-aotp/test/kwemu-jit-host.mjs', import.meta.url).href);
const M32 = !!process.env.MEM32, queue = [], jit = createJitHost({ available: !process.env.NOJIT, mem32: M32, aotPre: !!process.env.PRE, splatCheck: false, onWant: (pc, bytes) => queue.push({ pc, bytes }) }); let mem;
const inst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(hp)), { unkernel: jit.imports, env: { host_write: (fd, p, l) => process.stderr.write(Buffer.from(mem.buffer, Number(p), Number(l))), host_now_ns: () => Number(process.hrtime.bigint()) } });
const ex: any = inst.exports; mem = ex.memory; jit.attach(ex);
const trace = new Uint8Array(fs.readFileSync(tf)), spec = sf ? new Uint8Array(fs.readFileSync(sf)) : null;
for (let k = 0; k < Number(process.env.REPEAT ?? 1); k++) {
  // FINAL=1: pass 1 runs with the JIT and only counts (DYN = threshold); its end takes one snapshot of everything, installed for
  // the later passes, which ask for nothing more: a second boot from a first boot's code
  const final = !!process.env.FINAL;
  const dyn = process.env.DYN && !(final && k) ? { threshold: Number(process.env.DYN), delay: Number(process.env.DELAY ?? 0), queue, period: Number(process.env.PERIOD ?? 0), min: Number(process.env.MIN ?? 1) } : null;
  const r = replay(ex, mem, trace, { ref: !!process.env.REF, spec: k ? null : spec, again: !!(k && (spec || dyn || final)), flags: Number(process.env.AOT ?? 20), idx: M32 ? Number : BigInt, dyn });
  if (final && k === 0 && process.env.SEEN) for (const x of process.env.SEEN.split(',')) { const v = BigInt(ex.kwh_rseen(BigInt('0x' + x))); console.log('seen', x, v ? (v >> 16n).toString(16) + '+' + (v & 0xffffn) : 'none'); }
  if (final && k === 0) {
    const n = Number(ex.kwh_rsnapshot()), at = Number(ex.kwh_rsnapat()), b = new BigUint64Array(mem.buffer, at, n).slice();
    if (process.env.SNAPOUT) fs.writeFileSync(process.env.SNAPOUT, b);
    const ptr = Number(ex.kwh_buf(1n)); new BigUint64Array(mem.buffer, ptr + (96 << 20), n).set(b);
    const t = performance.now(), len = Number(ex.kwh_raot(BigInt(96 << 20), (Number(process.env.AOT ?? 20) | 1 << 30) >>> 0));
    console.log(`final snapshot: ${n} u64, module ${len} bytes in ${(performance.now() - t).toFixed(0)} ms, [insns bytes skipped irreducible bugs funcs] ${Array.from(new BigUint64Array(mem.buffer, Number(ex.kwh_buf(1n)), 6))}, entries ${b[0]} alts ${b[1 + Number(b[0])]}`);
  }
  if (dyn) console.log(`dyn: ${jit.stats.wants ?? 0} asked, ${r.snaps ?? 0} snapshots (${(r.snapMs ?? 0).toFixed(0)} ms, not counted), ${r.installed} installed, translated in ${r.translateMs.toFixed(0)} ms (not counted)`);
  console.log(`${tf.split('/').pop()} ${r.bad ? 'DIFFERS ' + r.bad : 'equal'}: ${r.slices} slices ${JSON.stringify(r.events)}, ${(r.insns / 1e6).toFixed(1)} M instructions, ${r.ms.toFixed(0)} ms (${(r.ms * 1e6 / r.insns).toFixed(2)} ns each; second half ${((r.ms - r.half.ms) * 1e6 / (r.insns - r.half.insns)).toFixed(2)}) compiles ${jit.stats.compiles}${spec && !k ? ` aot: build ${r.buildMs.toFixed(0)} ms, module ${r.module}, compile ${jit.stats.aot.moduleMs.toFixed(0)} ms, [insns bytes skipped irreducible bugs funcs] ${r.st.slice(0, 6)}, ` : ''}${r.counters ? ` counters [enters hb fills finds validates insns] ${r.counters}` : ''}`);
}
if (process.env.HBS) { const h = new BigUint64Array(mem.buffer, Number(ex.kwh_rhbs()), 2048); const l = []; for (let i = 0; i < 1024; i++) if (h[2 * i + 1]) l.push([h[2 * i], h[2 * i + 1]]); l.sort((a, b) => Number(b[1] - a[1])); console.log('hand-backs at', l.slice(0, 12).map(([p, n]) => p.toString(16) + ':' + n).join(' ')); }
if (jit.stats.errors.length) console.log(jit.stats.errors.slice(0, 3));
