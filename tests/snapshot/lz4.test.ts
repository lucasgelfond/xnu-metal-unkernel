// Tests and throughput/ratio microbenchmark for web/snap-lz4.ts (tools/snap-lz4/lz4.zig).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { createLz4 } from '../../web/snap-lz4.ts';

const lz4 = createLz4();

function eq(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function roundtrip(buf, label) {
  const z = lz4.compress(buf);
  assert.ok(z.length <= buf.length + 1, `${label}: compressed ${z.length} > raw+1 ${buf.length + 1}`);
  const out = lz4.decompress(z, buf.length);
  assert.ok(eq(out, buf), `${label}: roundtrip mismatch (len=${buf.length})`);
  // Also test without expectedLen
  const out2 = (lz4.decompress as any)(z);
  assert.ok(eq(out2, buf), `${label}: roundtrip without expectedLen mismatch`);
  return z;
}

// 1. Edge-case sizes
for (const n of [0, 1, 2, 3, 4, 5, 11, 12, 13, 14, 15, 16, 17, 255, 256, 270, 271, 525, 1024, 65535, 65536, 262144]) {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 131 + 17) & 0xff;
  roundtrip(b, `seq-${n}`);
  roundtrip(new Uint8Array(n), `zero-${n}`);
}

// 2. All-zero 256 KiB compression ratio + isZero
const z256 = new Uint8Array(262144);
assert.equal(lz4.isZero(z256), true);
const z256c = roundtrip(z256, 'zero-256k');
assert.ok(z256c.length < 1200, `256 KiB zeros should compress to < 1200 B, got ${z256c.length}`);
z256[262143] = 1;
assert.equal(lz4.isZero(z256), false);
roundtrip(z256, 'zero-256k-tail1');

// 3. Repeating patterns (overlapping offsets 1..7, >=8, and MAX_DIST=65535 / 65536 boundary)
for (const period of [1, 2, 3, 4, 5, 6, 7, 8, 9, 13, 64, 1024, 65534, 65535, 65536, 65537]) {
  const n = Math.max(period * 3 + 17, 100000);
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = ((i % period) * 37 + 11) & 0xff;
  roundtrip(b, `period-${period}`);
}

// 4. Pure random (incompressible -> raw flag 0)
const rnd = crypto.randomBytes(262144);
const rndZ = roundtrip(rnd, 'random-256k');
assert.equal(rndZ[0], 0, 'incompressible block should use raw flag 0');
assert.equal(rndZ.length, rnd.length + 1);

// 5. Fuzz 300 mixed buffers (semi-compressible RAM-like patterns: sparse zero runs + pointers + text)
let seed = 0x12345678;
const rng = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed; };
for (let t = 0; t < 300; t++) {
  const n = (t < 50) ? (rng() % 2048) : (rng() % 300000);
  const b = new Uint8Array(n);
  let p = 0;
  while (p < n) {
    const kind = rng() % 4;
    const len = Math.min(n - p, 1 + (rng() % 4096));
    if (kind === 0) {
      // zeros
    } else if (kind === 1) {
      // repeated 8-byte pointer-like values
      const v0 = rng() & 0xff, v1 = rng() & 0xff, v2 = rng() & 0xff, v3 = rng() & 0xff;
      for (let i = 0; i < len; i++) b[p + i] = [v0, v1, v2, v3, 0x01, 0x80, 0x00, 0x00][i & 7];
    } else if (kind === 2) {
      // copy from earlier in buffer
      const src = p > 0 ? rng() % p : 0;
      for (let i = 0; i < len; i++) b[p + i] = p > 0 ? b[src + (i % (p - src || 1))] : (rng() & 0xff);
    } else {
      // random bytes
      for (let i = 0; i < len; i++) b[p + i] = rng() & 0xff;
    }
    p += len;
  }
  roundtrip(b, `fuzz-${t}`);
}

// 6. Corrupt / truncated / malicious compressed inputs must throw cleanly (never wasm trap)
const good = lz4.compress(Buffer.from('hello world '.repeat(5000)));
const corruptCases = [
  new Uint8Array([]),
  new Uint8Array([2, 0, 0, 0, 0, 0]),             // bad flag
  new Uint8Array([0, 1, 2, 3]),                   // raw length mismatch
  new Uint8Array([1, 1, 2, 3]),                   // truncated rawLen header
  new Uint8Array([1, 0x60, 0xea, 0, 0, 0xF0]),    // truncated lit_len ext (60000 = 0xea60)
  new Uint8Array([1, 0x60, 0xea, 0, 0, 0xF0, 255, 255]), // truncated lit_len ext loop
  new Uint8Array([1, 0x60, 0xea, 0, 0, 0x50, 1, 2]),     // truncated literals
  new Uint8Array([1, 0x60, 0xea, 0, 0, 0x10, 65, 0]),    // truncated offset
  new Uint8Array([1, 0x60, 0xea, 0, 0, 0x10, 65, 0, 0]), // offset = 0
  new Uint8Array([1, 0x60, 0xea, 0, 0, 0x10, 65, 5, 0]), // offset > op
  new Uint8Array([1, 0x60, 0xea, 0, 0, 0x1F, 65, 1, 0]), // truncated match_len ext
  new Uint8Array([1, 0x60, 0xea, 0, 0, 0x1F, 65, 1, 0, 255, 255, 255, 255, 255]), // match overflow dst_cap
  new Uint8Array([1, 0xff, 0xff, 0xff, 0x7f, 0]), // implausible rawLen
];
for (let i = 0; i < corruptCases.length; i++) {
  assert.throws(() => lz4.decompress(corruptCases[i], 60000), `corrupt case ${i} should throw`);
}
// Random mutations of valid compressed stream: must either throw or never trap/OOB
for (let t = 0; t < 200; t++) {
  const m = good.slice(0, 1 + (rng() % good.length));
  for (let k = 0; k < 3; k++) m[1 + (rng() % Math.max(1, m.length - 1))] = rng() & 0xff;
  try {
    const out = lz4.decompress(m, 60000);
    assert.equal(out.length, 60000);
  } catch (e) {
    assert.ok(!(e instanceof WebAssembly.RuntimeError), `wasm trap on corrupt input: ${e}`);
  }
}

// 7. Large buffer (> 256 KiB, e.g. 4 MiB GPU texture)
const tex = new Uint8Array(4 * 1024 * 1024);
for (let i = 0; i < tex.length; i += 4) { tex[i] = (i >> 8) & 0xff; tex[i + 1] = 0x40; tex[i + 2] = 0x80; tex[i + 3] = 0xff; }
roundtrip(tex, 'tex-4m');

console.log('ALL LZ4 CORRECTNESS & CORRUPTION TESTS PASSED');

// 8. Throughput & ratio benchmark on real data (xnu.wasm sliced into 256 KiB units)
const samplePath = new URL('../../../../work/site-main-smp/shared/xnu.wasm', import.meta.url);
if (fs.existsSync(samplePath)) {
  const raw = fs.readFileSync(samplePath);
  const unit = 262144;
  const chunks = [];
  for (let o = 0; o < raw.length; o += unit) chunks.push(raw.subarray(o, Math.min(o + unit, raw.length)));
  // Warm up V8
  for (const c of chunks.slice(0, 10)) lz4.decompress(lz4.compress(c), c.length);

  const t0 = performance.now();
  const zChunks = chunks.map((c) => lz4.compress(c));
  const tc = performance.now() - t0;

  const t1 = performance.now();
  for (let i = 0; i < chunks.length; i++) {
    const d = lz4.decompress(zChunks[i], chunks[i].length);
    if (d[0] !== chunks[i][0]) throw new Error('mismatch');
  }
  const td = performance.now() - t1;

  const lz4Bytes = zChunks.reduce((a, z) => a + z.length, 0);
  const t2 = performance.now();
  let gzBytes = 0;
  for (const c of chunks) gzBytes += zlib.gzipSync(c).length;
  const tgz = performance.now() - t2;

  const mb = raw.length / 2 ** 20;
  console.log(`Benchmark on xnu.wasm (${mb.toFixed(1)} MiB, ${chunks.length} x 256 KiB):`);
  console.log(`  LZ4  compress:   ${tc.toFixed(1)} ms (${(mb / (tc / 1000)).toFixed(0)} MiB/s), size ${(lz4Bytes / 2 ** 20).toFixed(2)} MiB (${(100 * lz4Bytes / raw.length).toFixed(1)}%)`);
  console.log(`  LZ4  decompress: ${td.toFixed(1)} ms (${(mb / (td / 1000)).toFixed(0)} MiB/s)`);
  console.log(`  gzip compress:   ${tgz.toFixed(1)} ms (${(mb / (tgz / 1000)).toFixed(0)} MiB/s), size ${(gzBytes / 2 ** 20).toFixed(2)} MiB (${(100 * gzBytes / raw.length).toFixed(1)}%)`);
  console.log(`  Speedup (1 core): ${(tgz / tc).toFixed(1)}x faster compress, size ratio LZ4/gzip = ${(lz4Bytes / gzBytes).toFixed(2)}x`);
}
