// SPDX-License-Identifier: GPL-2.0-or-later
// The specs of kwemu's whole-function compile (patches/kwemu 0025, src/a64/jit/aot.zig snapshot): what a snapshot hands the compile
// Worker, as a BigUint64Array: ne, entries..., na, alternative entries..., edges (0), nruns, (pc, words)..., the words (u32, in
// the runs' order, padded to an even count). Here: parse, merge (union of several), move (every address by a delta), and the
// part of a spec inside the shared cache, relative to the cache's start (what the persistent cache keeps, host/aot-worker.ts).
// The words of ARM64 code are the same wherever the cache sits (its branches, ADR and ADRP are pc-relative; jump tables are
// offsets), so a spec saved in one boot is translated for another boot's slide by moving the addresses alone.

export function parse(spec) {
  let p = 0;
  const ne = Number(spec[p++]);
  const ents = Array.from(spec.subarray(p, p + ne), Number); p += ne;
  const na = Number(spec[p++]);
  const alts = Array.from(spec.subarray(p, p + na), Number); p += na;
  if (spec[p] !== 0n) throw new Error('aot spec: edges not supported');
  const nr = Number(spec[p + 1]); p += 2;
  const runs = new Array(nr);
  let npcs = 0;
  for (let i = 0; i < nr; i++) { runs[i] = { pc: Number(spec[p + 2 * i]), n: Number(spec[p + 2 * i + 1]), at: npcs }; npcs += runs[i].n; }
  p += 2 * nr;
  // the words: u32 view of the rest (copied: the spec's buffer may be a transferred or reused one)
  const words = new Uint32Array(spec.buffer.slice(spec.byteOffset + p * 8, spec.byteOffset + p * 8 + npcs * 4));
  return { ents, alts, runs, words };
}

export function build({ ents, alts, runs, words }) {
  const ne = ents.length, na = alts.length, nr = runs.length;
  let npcs = 0; for (const r of runs) npcs += r.n;
  const len = 1 + ne + 1 + na + 2 + 2 * nr + ((npcs + 1) >> 1);
  const out = new BigUint64Array(len);
  let p = 0;
  out[p++] = BigInt(ne); for (const e of ents) out[p++] = BigInt(e);
  out[p++] = BigInt(na); for (const e of alts) out[p++] = BigInt(e);
  out[p++] = 0n; out[p++] = BigInt(nr);
  for (const r of runs) { out[p++] = BigInt(r.pc); out[p++] = BigInt(r.n); }
  const w = new Uint32Array(out.buffer, p * 8, npcs + (npcs & 1));
  let i = 0;
  for (const r of runs) { w.set(words.subarray(r.at, r.at + r.n), i); i += r.n; }
  return out;
}

// Union of parsed specs (entries win over alternative entries; overlapping runs are joined, their words are the same code).
export function merge(list) {
  const ents = new Set<number>(), alts = new Set<number>(), all: any[] = [];
  for (const s of list) {
    for (const e of s.ents) ents.add(e);
    for (const e of s.alts) alts.add(e);
    for (const r of s.runs) all.push({ pc: r.pc, n: r.n, src: s, at: r.at });
  }
  for (const e of ents) alts.delete(e);
  all.sort((a, b) => a.pc - b.pc);
  const runs = [], groups = [];
  for (const r of all) {
    const l = groups[groups.length - 1];
    if (l && r.pc <= l.end) { l.parts.push(r); l.end = Math.max(l.end, r.pc + 4 * r.n); } else groups.push({ pc: r.pc, end: r.pc + 4 * r.n, parts: [r] });
  }
  let npcs = 0; for (const g of groups) npcs += (g.end - g.pc) / 4;
  const words = new Uint32Array(npcs);
  let at = 0;
  for (const g of groups) {
    const n = (g.end - g.pc) / 4;
    for (const r of g.parts) words.set(r.src.words.subarray(r.at, r.at + r.n), at + (r.pc - g.pc) / 4);
    runs.push({ pc: g.pc, n, at });
    at += n;
  }
  return { ents: [...ents].sort((a, b) => a - b), alts: [...alts].sort((a, b) => a - b), runs, words };
}

export function move(s, delta) {
  return { ents: s.ents.map((x) => x + delta), alts: s.alts.map((x) => x + delta), runs: s.runs.map((r) => ({ ...r, pc: r.pc + delta })), words: s.words };
}

// The part inside [lo, hi): entries and alternative entries there, and the runs there (a run straddling an edge is dropped).
export function within(s, lo, hi) {
  const inr = (x) => x >= lo && x < hi;
  const runs = [], keep = [];
  let at = 0;
  for (const r of s.runs) if (inr(r.pc) && r.pc + 4 * r.n <= hi) { runs.push({ pc: r.pc, n: r.n, at }); keep.push(r); at += r.n; }
  const words = new Uint32Array(at);
  keep.forEach((r, i) => words.set(s.words.subarray(r.at, r.at + r.n), runs[i].at));
  // (an entry whose code was dropped is dropped too)
  const covered = (x) => { let a = 0, b = runs.length; while (a < b) { const m = (a + b) >> 1; if (runs[m].pc <= x) a = m + 1; else b = m; } return a > 0 && x < runs[a - 1].pc + 4 * runs[a - 1].n; };
  return { ents: s.ents.filter((x) => inr(x) && covered(x)), alts: s.alts.filter((x) => inr(x) && covered(x)), runs, words };
}

export const size = (s) => 4 * s.words.length + 8 * (s.ents.length + s.alts.length) + 16 * s.runs.length;
export const counts = (s) => ({ ents: s.ents.length, alts: s.alts.length, runs: s.runs.length, words: s.words.length });

// Keep only entries/alts NOT in `skip` (a Set of PCs already installed in the base module).
export function exclude(s, skip) {
  return {
    ents: s.ents.filter((x) => !skip.has(x)),
    alts: s.alts.filter((x) => !skip.has(x)),
    runs: s.runs,
    words: s.words,
  };
}
