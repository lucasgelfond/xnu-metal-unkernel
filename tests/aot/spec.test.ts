// host/aot-spec.ts and host/aot-store.ts: parse/build round trip, merge (union, joined overlapping runs, same words), move, the part
// inside the shared cache (entries without code are dropped), gzip and the Node directory store.   node tests/aot/spec.test.ts
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { parse, build, merge, move, within, counts } from '../../host/aot-spec.ts';
import { openStore, gz, ungz } from '../../host/aot-store.ts';

const mk = (ents, alts, runs) => { // runs: [pc, n, seed]
  let at = 0; const rs = [], ws = [];
  for (const [pc, n, seed] of runs) { rs.push({ pc, n, at }); at += n; for (let i = 0; i < n; i++) ws.push((seed * 2654435761 + (pc / 4 + i) * 40503) >>> 0); }
  return { ents, alts, runs: rs, words: Uint32Array.from(ws) };
};
const wordAt = (s, pc) => { for (const r of s.runs) if (pc >= r.pc && pc < r.pc + 4 * r.n) return s.words[r.at + (pc - r.pc) / 4]; return undefined; };

// round trip, odd and even word counts
for (const n of [3, 4]) {
  const s = mk([0x180001000], [0x180001010], [[0x180001000, n, 1], [0x180002000, 5, 1]]);
  const b = build(s), p = parse(b);
  assert.deepEqual(p.ents, s.ents); assert.deepEqual(p.alts, s.alts); assert.deepEqual(p.runs, s.runs); assert.deepEqual([...p.words], [...s.words]);
  assert.equal(b.length, 1 + 1 + 1 + 1 + 2 + 2 * 2 + Math.ceil((n + 5) / 2));
}
// merge: overlapping runs joined (same code: the same words at the same pc), alternative entries that are entries elsewhere vanish
const A = mk([0x180001000, 0x180003000], [0x180001020], [[0x180001000, 16, 7], [0x180003000, 4, 7]]);
const Bs = mk([0x180001040], [0x180001020, 0x180003000], [[0x180001020, 32, 7], [0x180009000, 2, 7]]); // overlaps A's first run, extends it
const M = merge([A, Bs]);
assert.deepEqual(M.ents, [0x180001000, 0x180001040, 0x180003000]);
assert.deepEqual(M.alts, [0x180001020]);
assert.deepEqual(M.runs.map((r) => [r.pc, r.n]), [[0x180001000, 40], [0x180003000, 4], [0x180009000, 2]]);
for (const pc of [0x180001000, 0x180001020, 0x18000107c, 0x180003004, 0x180009004]) assert.equal(wordAt(M, pc), wordAt(A, pc) ?? wordAt(Bs, pc), `word at ${pc.toString(16)}`);
// move and the part inside the cache (a run over the edge, and an entry without its code, are dropped)
const slide = 0x58bc000, base = 0x180000000 + slide;
const S = mk([base + 0x100, base + 0x2000, 0x100000000, base + 0x5000], [base + 0x110], [[base + 0x100, 8, 3], [base + 0x2000, 4, 3], [0x100000000, 4, 3], [base + 0xfffffff0, 8, 3]]);
const W = within(S, base, base + 0x1_0000_0000);
assert.deepEqual(W.ents, [base + 0x100, base + 0x2000]);   // 0x100000000 is outside, base+0x5000 has no code
assert.deepEqual(W.alts, [base + 0x110]);
assert.deepEqual(W.runs.map((r) => r.n), [8, 4]);
const R = move(W, -base);
assert.deepEqual(R.ents, [0x100, 0x2000]);
const slide2 = 0xba4000, back = move(R, 0x180000000 + slide2);
assert.equal(back.ents[0], 0x180000000 + slide2 + 0x100);
assert.deepEqual([...back.words], [...W.words], 'the words do not change with the slide');
// gzip and the Node store
const z = await gz(new Uint8Array(build(R).buffer));
assert.deepEqual(parse(new BigUint64Array((await ungz(z)).buffer)).ents, R.ents);
assert.equal(await openStore({}), null);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aot-store-'));
const st = await openStore({ XNU_AOT_DIR: dir });
assert.equal(await st.get('x'), null);
await st.put('x', z); assert.deepEqual([...(await st.get('x'))], [...z]); assert.equal(await st.usage(), z.length);
await st.remove('x'); assert.equal(await st.get('x'), null);
fs.rmSync(dir, { recursive: true });
console.log('aot spec/store: ok', JSON.stringify(counts(M)));
