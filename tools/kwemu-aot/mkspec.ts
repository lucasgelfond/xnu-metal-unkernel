// SPDX-License-Identifier: GPL-2.0-or-later
// mkspec.ts OUT COVER FUNCS.u64 REC:SLIDE[:hex] ...: the translator's input (spec with words) for the shared cache, from
// recordings: the functions that make COVER (0.999) of the executed cache instructions. FUNCS: sorted function starts, or - (none).
// AOT_RANGE=all: every address (a replayed trace's recording, any program), not only the shared cache.
import fs from 'node:fs';
import { load, isRet } from './rec.ts';
const [out, cover, ff, ...recs] = process.argv.slice(2);
const F = ff === '-' ? [] : Array.from(new BigUint64Array(fs.readFileSync(ff).buffer.slice(0)), Number);
const ALL = process.env.AOT_RANGE === 'all', LO = ALL ? 0 : 0x180000000, HI = ALL ? 2 ** 64 : 0x2e6460000, sx = (v, n) => (v << (32 - n)) >> (32 - n);
const word = new Map(), cnt = new Map(), edges = [], lasts = [], starts = new Set();
for (const r of recs) {
  const [file, sl] = r.split(':'), slide = parseInt(sl ?? '0', 16), { blocks, words, edges: ed } = load(file);
  for (const b of blocks) {
    const pc = b.pc - slide; if (pc < LO || pc >= HI || !b.count) continue;
    for (let k = 0; k < b.n; k++) { word.set(pc + 4 * k, words[b.off + k]); cnt.set(pc + 4 * k, (cnt.get(pc + 4 * k) ?? 0) + b.count); }
    lasts.push([pc + 4 * (b.n - 1), words[b.off + b.n - 1]]); starts.add(pc);
  }
  for (const [f, t, n] of ed) edges.push([f - slide, t - slide, n]);
}
const fidx = (pc) => { let lo = 0, hi = F.length; while (lo < hi) { const m = (lo + hi) >> 1; if (F[m] <= pc) lo = m + 1; else hi = m; } return lo - 1; };
const ent = new Set<number>(), jumps = [], ind = [];
for (const [pc, w] of lasts) {
  if ((w & 0xfc000000) >>> 0 === 0x94000000) ent.add(pc + 4 * sx(w & 0x3ffffff, 26));
  else if ((w & 0xfc000000) >>> 0 === 0x14000000) jumps.push([pc, pc + 4 * sx(w & 0x3ffffff, 26)]);
}
for (const [f, t] of edges) {
  const w = word.get(f); if (w === undefined || isRet(w) || !word.has(t)) continue;
  if ((w & 0xfffffc1f) >>> 0 === 0xd63f0000 || (w & 0xfefff800) >>> 0 === 0xd63f0800) ent.add(t); else { jumps.push([f, t]); ind.push([f, t]); }
}
for (const pc of word.keys()) { const i = fidx(pc); if (i >= 0 && F[i] === pc) ent.add(pc); }
let sorted; const span = (pc) => { let lo = 0, hi = sorted.length; while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m] <= pc) lo = m + 1; else hi = m; } return lo - 1; };
for (let more = true; more;) { more = false; sorted = [...ent].sort((a, b) => a - b); for (const [f, t] of jumps) if (!ent.has(t) && span(f) !== span(t)) { ent.add(t); more = true; } }
for (const e of [...ent]) if (!word.has(e)) ent.delete(e);
sorted = [...ent].sort((a, b) => a - b);
const wt = new Float64Array(sorted.length); let T = 0;
for (const [pc, n] of cnt) { T += n; const i = span(pc); if (i >= 0) wt[i] += n; }
const od = [...wt.keys()].sort((a, b) => wt[b] - wt[a]); let c = 0, k = 0; while (k < od.length && c < (cover as any) * T) c += wt[od[k++]];
const keep = new Set(od.slice(0, k)), ents = sorted.filter((_, i) => keep.has(i));
const pcs = [...word.keys()].filter((pc) => keep.has(span(pc))).sort((a, b) => a - b), ranges = [];
for (const pc of pcs) { const r = ranges[ranges.length - 1]; if (r && r[0] + 4 * r[1] === pc) r[1]++; else ranges.push([pc, 1]); }
const es = [...new Map(ind.filter(([f]) => keep.has(span(f))).map((x) => [x.join(), x])).values()].sort((a, b) => a[0] - b[0]);
const alts = [...new Set(lasts.flatMap(([pc, w]) => {
  const t = (w & 0xfc000000) >>> 0 === 0x14000000 ? pc + 4 * sx(w & 0x3ffffff, 26) : (w & 0xff000000) >>> 0 === 0x54000000 || (w & 0x7e000000) >>> 0 === 0x34000000 ? pc + 4 * sx((w >> 5) & 0x7ffff, 19) : (w & 0x7e000000) >>> 0 === 0x36000000 ? pc + 4 * sx((w >> 5) & 0x3fff, 14) : null;
  const o = []; if (t !== null && t <= pc && word.has(t) && span(t) === span(pc)) o.push(t);
  if (process.env.KW_RETURNS && word.has(pc + 4) && ((w & 0xfc000000) >>> 0 === 0x94000000 || (w & 0xfffffc1f) >>> 0 === 0xd63f0000 || (w & 0xfefff800) >>> 0 === 0xd63f0800)) o.push(pc + 4);
  return o;
}))].filter((p) => keep.has(span(p)) && !ent.has(p)).sort((a, b) => a - b);
const q = [ents.length, ...ents, alts.length, ...alts, es.length, ...es.flatMap((x) => [x[0], x[1]]), ranges.length, ...ranges.flat()];
fs.writeFileSync(out, Buffer.concat([Buffer.from(BigUint64Array.from(q, BigInt).buffer), Buffer.from(Uint32Array.from(pcs, (p) => word.get(p)).buffer)]));
console.log(`${sorted.length} entries in all, kept ${ents.length} (${(100 * c / T).toFixed(2)} % of ${(T / 1e9).toFixed(2)} G), ${pcs.length} instructions, ${ranges.length} ranges, ${es.length} indirect edges, ${alts.length} alternative entries`);
