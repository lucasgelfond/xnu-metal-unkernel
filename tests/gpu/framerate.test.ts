// host/framerate.ts: what counts as a frame, and host/gpu.ts's use of it (Dawn; no boot).
//   node --test tests/gpu/framerate.test.ts      (XNU_WEBGPU_PKG: Dawn's node_modules)
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { FrameRate } from '../../host/framerate.ts';
import { createGpu } from '../../host/gpu.ts';

test('frames in the last second, over ten, and the longest gap', () => {
  let t = 0; const r = new FrameRate(() => t);
  for (let i = 0; i < 120; i++) { t += 1000 / 60; r.present(true); }       // 2 s at 60
  assert.equal(r.read().fps, 60);
  t += 500; r.present(true);
  let f = r.read();
  assert.equal(f.longestGapMs, 500); assert.equal(f.fps, 31); assert.equal(f.drawn, 121);
  t += 20_000; f = r.read();
  assert.deepEqual([f.fps, f.fps10, f.longestGapMs, f.lastMs], [0, 0, 0, 20_000]);
});
test('a swap of the same picture is no frame, one the page never showed is none either', () => {
  let t = 0; const r = new FrameRate(() => t);
  r.present(true); t += 5; r.present(false); t += 5; r.present(true, true); t += 5; r.present(true);
  const f = r.read();
  assert.deepEqual([f.presents, f.drawn, f.overwritten, f.fps], [4, 3, 1, 2]);
});
test('host/gpu.ts counts what was drawn and swapped', async () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const { create, globals } = createRequire(path.resolve(process.env.XNU_WEBGPU_PKG ?? path.join(root, 'work/gpu-node/node_modules')) + '/')('webgpu');
  Object.assign(globalThis, globals);
  const mem = new ArrayBuffer(16 << 20), dv = new DataView(mem), A = 1 << 20, C = 2 << 20, S = 4 << 20, D = 8 << 20;
  dv.setUint32(A, 0x4757324d, true); dv.setUint32(A + 4, 1, true);
  const g = await createGpu({ gpu: create([]), memory: () => mem, onPixels: () => {}, pixelsMs: 0 });
  g.submit(0n, BigInt(mem.byteLength), 0n, 1n);   // all of memory is the test's, as a surface is (host/gpu.ts memoryRange)
  let seq = 0n;
  const cmd = async (op, ...f) => { dv.setUint32(C, op, true); dv.setUint32(C + 4, 8 + f.length * 8, true); f.forEach((x, i) => dv.setBigUint64(C + 8 + i * 8, BigInt(x), true)); g.submit(BigInt(C), BigInt(8 + f.length * 8), BigInt(A), ++seq); await g.idle(); };
  const draw = () => cmd(6, 1, 0, 0, 0, 64, 64, 1, 0, 0, 256, 0, S), show = async () => { assert.equal(g.present(D, 64, 64, 256, 0x42475241), true); await g.idle(); };
  await cmd(3, 1, 2, 80, 64, 64, 1, 1, 1, 1, 5, 0, 0);
  await draw(); await cmd(7, 1, 0, 0, 0, 64, 64, 1, 0, 0, 256, 0, D);
  await show(); await show(); await draw(); await show();
  const f = g.frameRate();
  assert.deepEqual([f.presents, f.drawn, f.overwritten, f.fps], [3, 2, 0, 2]);
});
test.after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 50));
