// bumpmax.ts IN OUT MIB: raise the declared maximum of a shared memory (defined or imported) to MIB, same byte length
import fs from 'node:fs';
const [,, inp, outp, mib] = process.argv; const b = Buffer.from(fs.readFileSync(inp)); const want = BigInt(mib) * 16n;
function rl(p) { let r = 0n, s = 0n, x; do { x = b[p++]; r |= BigInt(x & 127) << s; s += 7n; } while (x & 128); return [r, p]; }
function patchLim(p) {
  const flags = b[p++]; let [min, q] = rl(p); if (!(flags & 1)) return q; const at = q; let max; [max, q] = rl(q);
  const len = q - at; const o = []; let n = want; do { let x = Number(n & 127n); n >>= 7n; o.push(n ? x | 128 : x); } while (n);
  if (o.length !== len) throw new Error('leb length differs ' + o.length + ' vs ' + len);
  console.log('max', max, '->', want); o.forEach((x, i) => b[at + i] = x); return q;
}
for (let i = 8; i < b.length;) {
  const id = b[i]; let [n, j] = rl(i + 1); const end = j + Number(n);
  if (id === 5) { let [c, p] = rl(j); for (let k = 0n; k < c; k++) p = patchLim(p); }
  if (id === 2) { let [c, p] = rl(j); for (let k = 0n; k < c; k++) { let l; [l, p] = rl(p); p += Number(l); [l, p] = rl(p); p += Number(l); const kind = b[p++]; if (kind === 2) p = patchLim(p); else if (kind === 0) [, p] = rl(p); else if (kind === 1) { p++; p = (() => { const f = b[p++]; let [, q] = rl(p); if (f & 1) [, q] = rl(q); return q; })(); } else if (kind === 3) p += 2; else if (kind === 4) { p++; [, p] = rl(p); } } }
  i = end;
}
fs.writeFileSync(outp, b);
