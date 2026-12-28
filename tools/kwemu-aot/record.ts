// SPDX-License-Identifier: GPL-2.0-or-later
// What a guest executes, recorded from a kwemu built with -Dkwemu-record (JIT off).
//   node --import ./tools/kwemu-aot/record.ts <run.ts or the harness> ...   KW_RECORD=FILE
// Gives kwemu its import `unkernel.kw_host_record` (see src/emu/kwemu.zig) and, at exit, writes FILE:
// one JSON line {blocks, words, edges}, then, little endian, per block: pc u64, count f64, hash u32 x2, word offset u32,
// n | ends << 8 u32; the words (u32 each); per edge: from f64, to f64, count f64. The words are the guest's code
// (Apple's, for a macOS guest): the file stays on this machine.
import fs from 'node:fs';
const FILE = process.env.KW_RECORD;
if (FILE) {
  const CAP = 1 << 23, MASK = CAP - 1;
  const slot = new Int32Array(CAP).fill(-1);
  let nb = 0, cap = 1 << 18, wcap = 1 << 22, nw = 0;
  let pcs = new Float64Array(cap), cnt = new Float64Array(cap), h1 = new Uint32Array(cap), h2 = new Uint32Array(cap), off = new Uint32Array(cap), meta = new Uint32Array(cap);
  let words = new Uint32Array(wcap);
  const grow = () => { const d = (a) => { const b = new a.constructor(a.length * 2); b.set(a); return b; }; cap *= 2; pcs = d(pcs); cnt = d(cnt); h1 = d(h1); h2 = d(h2); off = d(off); meta = d(meta); };
  const cur = new Int32Array(1 << 18).fill(-1);      // block table entry -> block
  const ECAP = 1 << 21; const ef = new Float64Array(ECAP), et = new Float64Array(ECAP), en = new Float64Array(ECAP); let ne = 0, elost = 0;
  let mem, counts = 0, edges = 0, nedges = 0, nblocks = 0, calls = 0;
  function edge(f, t, n) {
    let i = (Math.imul(f % 4294967296 >>> 2, 0x9e3779b1) ^ Math.imul(t % 4294967296 >>> 2, 0x85ebca77)) >>> 11;
    for (let k = 0; k < 64; k++, i = (i + 1) & (ECAP - 1)) {
      if (en[i] === 0) { ef[i] = f; et[i] = t; en[i] = n; ne++; return; }
      if (ef[i] === f && et[i] === t) { en[i] += n; return; }
    }
    elost += n;
  }
  function record(kind, a, b, c) {
    calls++;
    if (kind === 0) {
      const pc = Number(b), ptr = Number(c & 0xffffffffffffn), n = Number(c >> 48n) & 0xff, ends = Number(c >> 56n) & 1;
      const w = new Uint32Array(mem.buffer, ptr, n);
      let x = 0x811c9dc5 ^ n, y = 0x9747b28c ^ ends;
      for (let k = 0; k < n; k++) { x = Math.imul(x ^ w[k], 0x01000193); x ^= x >>> 15; y = Math.imul(y ^ w[k], 0x5bd1e995); y = (y << 13) | (y >>> 19); }
      x >>>= 0; y >>>= 0;
      let i = (Math.imul((pc % 4294967296) >>> 2, 0x9e3779b1) ^ x) & MASK;
      for (;;) {
        const s = slot[i];
        if (s < 0) {
          if (nb === cap) grow();
          if (nw + n > wcap) { wcap *= 2; const z = new Uint32Array(wcap); z.set(words); words = z; }
          slot[i] = nb; pcs[nb] = pc; h1[nb] = x; h2[nb] = y; off[nb] = nw; meta[nb] = n | ends << 8; words.set(w, nw); nw += n;
          cur[Number(a)] = nb++;
          if (nb > CAP / 2) throw new Error('record: too many blocks');
          return;
        }
        if (pcs[s] === pc && h1[s] === x && h2[s] === y) { cur[Number(a)] = s; return; }
        i = (i + 1) & MASK;
      }
    } else if (kind === 1) { const s = cur[Number(a)]; if (s >= 0) cnt[s] += Number(b); }
    else if (kind === 2) edge(Number(a), Number(b), Number(c));
    else if (kind === 3) { counts = Number(a); edges = Number(b); nedges = Number(c & 0xffffffffn); nblocks = Number(c >> 32n); }
  }
  const real: (...args: any[]) => Promise<any> = WebAssembly.instantiate as any;
  (WebAssembly as any).instantiate = async (m, imp, ...r) => {
    if (!imp?.unkernel) return real(m, imp, ...r);
    imp.unkernel.kw_host_record = record; imp.unkernel.kw_host_trace ??= () => 0;
    mem = imp.env?.memory;
    const x = await real(m, imp, ...r); mem ??= (x.instance ?? x).exports.memory;
    return x;
  };
  let done = false;
  const save = () => {
    if (done || !mem || !counts) return; done = true;
    const c = new BigUint64Array(mem.buffer, counts, nblocks);
    for (let i = 0; i < nblocks; i++) if (c[i] && cur[i] >= 0) cnt[cur[i]] += Number(c[i]);
    const e = new BigUint64Array(mem.buffer, edges, nedges * 3);
    for (let i = 0; i < nedges; i++) if (e[3 * i + 2]) edge(Number(e[3 * i]), Number(e[3 * i + 1]), Number(e[3 * i + 2]));
    const fd = fs.openSync(FILE, 'w');
    fs.writeSync(fd, JSON.stringify({ blocks: nb, words: nw, edges: ne, edgesLost: elost, calls }) + '\n');
    const b = Buffer.alloc(nb * 32);
    for (let i = 0; i < nb; i++) { const o = i * 32; b.writeBigUInt64LE(BigInt(pcs[i]), o); b.writeDoubleLE(cnt[i], o + 8); b.writeUInt32LE(h1[i], o + 16); b.writeUInt32LE(h2[i], o + 20); b.writeUInt32LE(off[i], o + 24); b.writeUInt32LE(meta[i], o + 28); }
    fs.writeSync(fd, b);
    fs.writeSync(fd, new Uint8Array(words.buffer, 0, nw * 4));
    const eb = Buffer.alloc(ne * 24); let k = 0;
    for (let i = 0; i < ECAP; i++) if (en[i]) { eb.writeDoubleLE(ef[i], k); eb.writeDoubleLE(et[i], k + 8); eb.writeDoubleLE(en[i], k + 16); k += 24; }
    fs.writeSync(fd, eb); fs.closeSync(fd);
    process.stderr.write(`[record] ${nb} blocks, ${nw} words, ${ne} edges, ${calls} calls -> ${FILE}\n`);
  };
  process.on('exit', save);
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => process.exit(1));
}
