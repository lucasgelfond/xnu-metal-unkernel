// SPDX-License-Identifier: GPL-2.0-or-later
// units.ts HARNESS TRACE SPEC OUT: the units a CPU would collect from memory at run time (aot.collect: what control flow
// reaches from each entry, F.full, read from the guest's pages) for the entries of SPEC, after a replay of TRACE (so its
// pages are there), merged into one spec with words: what replay.ts takes instead of a recording's spec.
import fs from 'node:fs'; import { replay } from './replay-core.ts';
const [hp, tf, sf, of] = process.argv.slice(2);
const { createJitHost } = await import(process.env.JITHOST ?? new URL('../../work/kwemu-aotp/test/kwemu-jit-host.mjs', import.meta.url).href);
const jit = createJitHost({}); let mem;
const inst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(hp)), { unkernel: jit.imports, env: { host_write: (fd, p, l) => process.stderr.write(Buffer.from(mem.buffer, Number(p), Number(l))), host_now_ns: () => Number(process.hrtime.bigint()) } });
const ex: any = inst.exports; mem = ex.memory; jit.attach(ex);
const r = replay(ex, mem, new Uint8Array(fs.readFileSync(tf)), {});
if (r.bad) throw new Error('replay: ' + r.bad);
const sp = new BigUint64Array(new Uint8Array(fs.readFileSync(sf)).slice().buffer.slice(0, Math.floor(fs.statSync(sf).size / 8) * 8));
const entries = Array.from(sp.subarray(1, 1 + Number(sp[0])));
const ptr = Number(ex.kwh_buf(1n)), at = 64 << 20, cap = 8 << 20;
const word = new Map<number, number>(), ents: number[] = [], alts = new Set<number>(); let failed = 0, total = 0; const t0 = performance.now();
for (const e of entries) {
  const n = Number(ex.kwh_rcollect(e, BigInt(at), BigInt(cap)));
  if (!n) { failed++; continue; }
  const u = new BigUint64Array(mem.buffer, ptr + at, n), na = Number(u[2]), k = Number(u[4 + na]), ws = new Uint32Array(mem.buffer, ptr + at + 8 * (5 + na + 2 * k));
  for (let i = 0; i < na; i++) alts.add(Number(u[3 + i]));
  let w = 0;
  for (let i = 0; i < k; i++) { const pc = Number(u[5 + na + 2 * i]), c = Number(u[6 + na + 2 * i]); for (let j = 0; j < c; j++) word.set(pc + 4 * j, ws[w++]); total += c; }
  ents.push(Number(e));
}
const ms = performance.now() - t0;
const pcs = [...word.keys()].sort((a, b) => a - b), ranges = [];
for (const pc of pcs) { const l = ranges[ranges.length - 1]; if (l && l[0] + 4 * l[1] === pc) l[1]++; else ranges.push([pc, 1]); }
ents.sort((a, b) => a - b);
for (const e of ents) alts.delete(e);
const al = [...alts].sort((a, b) => a - b);
const q = [ents.length, ...ents, al.length, ...al, 0, ranges.length, ...ranges.flat()];
fs.writeFileSync(of, Buffer.concat([Buffer.from(BigUint64Array.from(q, BigInt).buffer), Buffer.from(Uint32Array.from(pcs, (p) => word.get(p)).buffer), Buffer.alloc(pcs.length & 1 ? 4 : 0)]));
console.log(`${ents.length} units, ${al.length} loop heads (${failed} not collected) in ${ms.toFixed(0)} ms, ${total} instructions collected, ${pcs.length} distinct, ${ranges.length} ranges`);
