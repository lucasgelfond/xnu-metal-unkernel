// A fast 256-bit checksum for hosts without an incremental SHA-256 (the page: WebCrypto digests one buffer at a time, async).
// It guards a snapshot file against truncation, torn writes and bit rot, not against an attacker: eight 32-bit multiply-rotate
// lanes over the bytes (about 1 GB/s in V8), mixed with the length at the end. Same interface as node:crypto's hashes:
// h.update(bytes | string), h.digest() -> 32 bytes.
const M1 = 0x85ebca6b | 0, M2 = 0xc2b2ae35 | 0, SEED = [0x243f6a88, 0x85a308d3, 0x13198a2e, 0x03707344, 0xa4093822, 0x299f31d0, 0x082efa98, 0xec4e6c89];
export function fastHash() {
  const l = new Int32Array(SEED), blk = new Uint8Array(32), blkW = new Int32Array(blk.buffer);
  let fill = 0, total = 0;
  const lanes = (w, at) => {   // 8 words
    for (let i = 0; i < 8; i++) { let h = Math.imul(l[i] ^ w[at + i], M1); h = (h << 13) | (h >>> 19); l[i] = Math.imul(h, 5) + 0x52dce729 | 0; }
  };
  return {
    update(data) {
      if (typeof data === 'string') data = new TextEncoder().encode(data);
      total += data.length;
      let p = 0;
      if (fill) {
        const n = Math.min(32 - fill, data.length);
        blk.set(data.subarray(0, n), fill); fill += n; p = n;
        if (fill < 32) return;
        lanes(blkW, 0); fill = 0;
      }
      const whole = (data.length - p) & ~31;
      if (whole) {
        let src = data.subarray(p, p + whole);
        if (src.byteOffset & 3) src = src.slice();   // (an aligned copy)
        const w = new Int32Array(src.buffer, src.byteOffset, whole >> 2);
        for (let i = 0; i < w.length; i += 8) {
          for (let j = 0; j < 8; j++) { let h = Math.imul(l[j] ^ w[i + j], M1); h = (h << 13) | (h >>> 19); l[j] = Math.imul(h, 5) + 0x52dce729 | 0; }
        }
        p += whole;
      }
      if (p < data.length) { blk.set(data.subarray(p), 0); fill = data.length - p; }
    },
    digest() {
      blk.fill(0, fill); blkW[7] ^= fill;
      lanes(blkW, 0);
      const out = new Uint8Array(32), o = new Int32Array(out.buffer);
      for (let i = 0; i < 8; i++) {
        let h = l[i] ^ total ^ Math.floor(total / 4294967296) ^ Math.imul(l[(i + 1) & 7], M2);
        h ^= h >>> 16; h = Math.imul(h, M1); h ^= h >>> 13; h = Math.imul(h, M2); h ^= h >>> 16;
        o[i] = h;
      }
      return out;
    },
  };
}
