// XNU_GPU_CAPTURE: one process's batches with its buffers' contents, and which tiles of a big texture its copies carry
import test from 'node:test';
import assert from 'node:assert/strict';
import { host } from './harness.ts';

test('the named process is captured and no other', async () => {
  const kept = [], W = 1024, N = W * 1024 * 4;
  const H = await host({ shaders: false, env: { XNU_GPU_CAPTURE: 'Wall' }, cache: { get: () => undefined, set() {}, keepDrop: (n, j) => kept.push([n, JSON.parse(j)]) } });
  const work = async (P, id) => {
    const b = H.alloc(4096), src = H.alloc(N), dst = H.alloc(N); H.u8.fill(7, b, b + 4096); H.u8.fill(1, src + 512 * W * 4, src + N);   // the top tiles are zeros
    await P.run([1, id, 4096, b], [3, id + 1, 2, 70, W, 1024, 1, 1, 1, 1, 7, 0, 0], [6, id + 1, 0, 0, 0, W, 1024, 1, 0, 0, W * 4, 0, src]);
    await P.run([7, id + 1, 0, 0, 0, W, 1024, 1, 0, 0, W * 4, 0, dst]);
  };
  const A = H.process(1 << 20, '7 Wall (uid 501)'), B = H.process(2 << 20, '8 Other (uid 501)');
  await A.hello(); await B.hello(); await work(A, 50); await work(B, 50);
  const said = H.logs.filter((l) => l.startsWith('[gpu] capture'));
  assert.equal(said.length, 2, H.logs.join('\n')); assert.ok(said.every((l) => l.includes('Wall') && /: \.\.\/##$/.test(l)), said.join('\n'));
  assert.match(said[0], /write at 0,0 into/); assert.match(said[1], /read .*from/);
  assert.equal(kept.length, 2); assert.ok(kept.every(([n, j]) => /^capture-\d{6}-.*Wall/.test(n) && Buffer.from(j.batch, 'base64').length > 0));
  assert.ok(kept[1][1].buffers.some((x) => x.id === 50 && Buffer.from(x.data, 'base64').every((v) => v === 7)));
});
