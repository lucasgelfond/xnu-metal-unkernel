// The seeded generator the host gives the kernel with XNU_SEED (host/kernel.ts): repeatable, and without the short loops
// of the 32-bit generator it replaced (419 bytes after 15,177).   node tests/host/random.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seededRng } from '../../host/kernel.ts';

test('same seed, same bytes; another seed, others', () => {
  const a = new Uint8Array(1000), b = new Uint8Array(1000), c = new Uint8Array(1000);
  seededRng(1).fill(a); seededRng(1).fill(b); seededRng(2).fill(c);
  assert.deepEqual(a, b); assert.notDeepEqual(a, c);
});
test('no short loop: 200,000 16-byte values are distinct, for many seeds', () => {
  for (const seed of [0, 1, 2, 12345, 0xffffffff]) {
    const r = seededRng(seed), seen = new Set(), v = new Uint8Array(16);
    for (let i = 0; i < 200000; i++) { r.fill(v); seen.add(Buffer.from(v).toString('latin1')); }
    assert.equal(seen.size, 200000, `seed ${seed}`);
  }
});
test('bytes are even', () => {
  const n = 1 << 20, v = new Uint8Array(n), c = new Array(256).fill(0);
  seededRng(7).fill(v); for (const x of v) c[x]++;
  let chi = 0; for (const k of c) chi += (k - n / 256) ** 2 / (n / 256);
  assert.ok(chi > 180 && chi < 345, `chi square ${chi} for 255 degrees of freedom`);
});
test('the state saved and loaded goes on the same way', () => {
  const r = seededRng(3), x = new Uint8Array(64), y = new Uint8Array(64);
  r.fill(x); const s = [...r.state]; r.fill(x);
  const q = seededRng(99); q.state.set(s); q.fill(y);
  assert.deepEqual(x, y);
});
