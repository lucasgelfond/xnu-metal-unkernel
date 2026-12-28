// SPDX-License-Identifier: GPL-2.0-or-later
// Specs with words (aot.collect's units: n, entries, na, alts, 0 edges, k, (pc, n)..., words) merged into one: the entries
// and alternative entries of all, the union of their code. Overlapping ranges must agree (the same memory, read at once).
export function mergeSpecs(specs) {
  const word = new Map<number, number>(), ents = new Set<number>(), alts = new Set<number>();
  for (const u of specs) {
    const n = Number(u[0]); let p = 1;
    for (let i = 0; i < n; i++) ents.add(Number(u[p++]));
    const na = Number(u[p++]); for (let i = 0; i < na; i++) alts.add(Number(u[p++]));
    const m = Number(u[p++]); p += 2 * m;
    const k = Number(u[p++]); const rs = []; for (let i = 0; i < k; i++) { rs.push([Number(u[p]), Number(u[p + 1])]); p += 2; }
    const ws = new Uint32Array(u.buffer, u.byteOffset + 8 * p);
    let w = 0; for (const [pc, c] of rs) for (let j = 0; j < c; j++) word.set(pc + 4 * j, ws[w++]);
  }
  for (const e of ents) alts.delete(e);
  const pcs = [...word.keys()].sort((a, b) => a - b), ranges = [];
  for (const pc of pcs) { const l = ranges[ranges.length - 1]; if (l && l[0] + 4 * l[1] === pc) l[1]++; else ranges.push([pc, 1]); }
  const e = [...ents].sort((a, b) => a - b), al = [...alts].sort((a, b) => a - b);
  const head = [e.length, ...e, al.length, ...al, 0, ranges.length, ...ranges.flat()];
  const out = new BigUint64Array(head.length + Math.ceil(pcs.length / 2));
  out.set(head.map(BigInt)); const w32 = new Uint32Array(out.buffer, 8 * head.length, pcs.length); pcs.forEach((pc, i) => { w32[i] = word.get(pc); });
  return out;
}
