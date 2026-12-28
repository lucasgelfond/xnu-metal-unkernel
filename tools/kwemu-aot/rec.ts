// SPDX-License-Identifier: GPL-2.0-or-later
// Reading a recording (record.ts), and what the translator takes from it.
import fs from 'node:fs';
export const isRet = (w) => (w & 0xfffffc1f) >>> 0 === 0xd65f0000 || (w & 0xfffffbff) >>> 0 === 0xd65f0bff;
export function load(file) {
  const b = fs.readFileSync(file), nl = b.indexOf(10), h = JSON.parse(b.subarray(0, nl) as any);
  const u = new Uint8Array(b.subarray(nl + 1)).buffer, v = new DataView(u);
  const blocks = [];
  for (let i = 0, o = 0; i < h.blocks; i++, o += 32)
    blocks.push({ pc: Number(v.getBigUint64(o, true)), count: v.getFloat64(o + 8, true), h: v.getUint32(o + 16, true) * 2 ** 20 + (v.getUint32(o + 20, true) >>> 12), off: v.getUint32(o + 24, true), n: v.getUint32(o + 28, true) & 0xff, ends: v.getUint32(o + 28, true) >> 8 });
  let o = h.blocks * 32;
  const words = new Uint32Array(u, o, h.words); o += h.words * 4;
  const edges = [];
  for (let i = 0; i < h.edges; i++, o += 24) edges.push([v.getFloat64(o, true), v.getFloat64(o + 8, true), v.getFloat64(o + 16, true)]);
  return { h, blocks, words, edges };
}
const sx = (v, n) => (v << (32 - n)) >> (32 - n);
// One address space (one program): function entries, indirect edges within a function, executed ranges.
export function spec(rec, start, returns = !!globalThis.process?.env?.KW_RETURNS) {
  const { blocks, words, edges } = rec;
  const last = (b) => words[b.off + b.n - 1], endpc = (b) => b.pc + 4 * (b.n - 1);
  const ent = new Set(start ? [start] : []);
  const word = new Map(); for (const b of blocks) for (let k = 0; k < b.n; k++) word.set(b.pc + 4 * k, words[b.off + k]);
  const jumps = [];
  for (const b of blocks) {
    const w = last(b);
    if ((w & 0xfc000000) >>> 0 === 0x94000000) ent.add(endpc(b) + 4 * sx(w & 0x3ffffff, 26));
    else if ((w & 0xfc000000) >>> 0 === 0x14000000) jumps.push([endpc(b), endpc(b) + 4 * sx(w & 0x3ffffff, 26)]);
  }
  const ind = [];
  for (const [f, t] of edges) {
    const w = word.get(f); if (w === undefined || isRet(w)) continue;
    if ((w & 0xfffffc1f) >>> 0 === 0xd63f0000 || (w & 0xfefff800) >>> 0 === 0xd63f0800) ent.add(t); else { jumps.push([f, t]); ind.push([f, t]); }
  }
  // a jump out of its function's span is a tail call
  let sorted;
  const span = (pc) => { let lo = 0, hi = sorted.length; while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m] <= pc) lo = m + 1; else hi = m; } return lo - 1; };
  for (let more = true; more;) {
    more = false; sorted = [...ent].sort((a, b) => a - b);
    for (const [f, t] of jumps) if (!ent.has(t) && span(f) !== span(t)) { ent.add(t); more = true; }
  }
  for (const e of [...ent]) if (!word.has(e)) ent.delete(e);
  const ex = [...word.keys()].sort((a, b) => a - b), ranges = [];
  for (const pc of ex) { const r = ranges[ranges.length - 1]; if (r && r[0] + 4 * r[1] === pc) r[1]++; else ranges.push([pc, 1]); }
  // loop heads (targets of backward branches), and with `returns` the return sites of calls
  const alts = new Set<number>();
  for (const b of blocks) {
    const w = last(b), pc = endpc(b); let t = null;
    if ((w & 0xfc000000) >>> 0 === 0x14000000) t = pc + 4 * sx(w & 0x3ffffff, 26);
    else if ((w & 0xff000000) >>> 0 === 0x54000000 || (w & 0x7e000000) >>> 0 === 0x34000000) t = pc + 4 * sx((w >> 5) & 0x7ffff, 19);
    else if ((w & 0x7e000000) >>> 0 === 0x36000000) t = pc + 4 * sx((w >> 5) & 0x3fff, 14);
    if (t !== null && t <= pc && word.has(t) && span(t) === span(pc)) alts.add(t);
    if (returns && ((w & 0xfc000000) >>> 0 === 0x94000000 || (w & 0xfffffc1f) >>> 0 === 0xd63f0000 || (w & 0xfefff800) >>> 0 === 0xd63f0800) && word.has(pc + 4)) alts.add(pc + 4);
  }
  for (const e of ent) alts.delete(e);
  return { alts: [...alts].sort((a, b) => a - b), entries: [...ent].sort((a, b) => a - b), edges: ind.sort((a, b) => a[0] - b[0]), exec: ranges };
}
export function pack(s) {
  const q = [s.entries.length, ...s.entries, s.alts.length, ...s.alts, s.edges.length, ...s.edges.flat(), s.exec.length, ...s.exec.flat()];
  return BigUint64Array.from(q, BigInt);
}
