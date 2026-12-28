// host/gpu.ts present(): the display from a guest texture, by surface format, without a boot: textures written and
// copied back as the guest's Metal does (gpu/metal2webgpu/guest/m2w_proto.h), then swapped. Half-float (RGhA)
// surfaces must come out as the kernel's copy path shows them (port/iokit-wasm/wasm_scanout.h,
// scanout-format.test.ts): all 65536 halves in each channel. WebGPU: Dawn's `webgpu` package.
//   node --test tests/gpu/present-format.test.ts     (Node 24: Float16Array; XNU_WEBGPU_PKG: its node_modules)
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createGpu } from '../../host/gpu.ts';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const pkg = process.env.XNU_WEBGPU_PKG ?? path.join(root, 'work/gpu-node/node_modules');
const { create, globals } = createRequire(path.resolve(pkg) + '/')('webgpu');
Object.assign(globalThis, globals);
const BGRA = 0x42475241, RGhA = 0x52476841, MTL = { [BGRA]: 80, [RGhA]: 115 };
const byte = (f) => (f > 0 ? Math.min(255, Math.floor(f * 255 + 0.5)) : 0);   // NaN and negatives: 0

// a fresh host GPU: errors collected, pixels of each displayed frame
async function host() {
  const mem = new ArrayBuffer(64 << 20), dv = new DataView(mem), u8 = new Uint8Array(mem), logs = [], frames = [];
  const A = 1 << 20;
  dv.setUint32(A, 0x4757324d, true); dv.setUint32(A + 4, 1, true);
  let heap = A + 4096, seq = 0n;
  const alloc = (n) => { const p = heap; heap += Math.ceil(n / 256) * 256; return p; };
  const g = await createGpu({ gpu: create([]), memory: () => mem, log: ((s) => { logs.push(s); }) as any, onPixels: (px, w, h) => frames.push({ px, w, h }), pixelsMs: 0 });
  g.submit(0n, BigInt(mem.byteLength), 0n, 1n);   // all of memory is the test's, as a surface is (host/gpu.ts memoryRange)
  const cmd = async (...cmds) => {
    const b = Buffer.concat(cmds.map(([op, ...f]) => { const o = Buffer.alloc(8 + f.length * 8); o.writeUInt32LE(op, 0); o.writeUInt32LE(o.length, 4); f.forEach((x, i) => o.writeBigUInt64LE(BigInt(x), 8 + i * 8)); return o; }));
    const p = alloc(b.length); u8.set(b, p);
    g.submit(BigInt(p), BigInt(b.length), BigInt(A), ++seq); await g.idle();
    assert.equal(dv.getBigUint64(A + 24, true), 0n, 'host error: ' + logs.join(' | '));
  };
  let id = 0;
  return { g, u8, alloc, logs, frames, cmd,
    // a texture holding `px` (tight rows), copied back whole into its surface: what XnuCpuMetal does after a command buffer
    async texture(fmt, w, h, px, surface = null) {
      const t = ++id, bpr = w * (fmt === RGhA ? 8 : 4), src = alloc(px.byteLength), dst = surface ?? alloc(bpr * h);
      u8.set(new Uint8Array(px.buffer, px.byteOffset, px.byteLength), src);
      await cmd([3, t, 2, MTL[fmt], w, h, 1, 1, 1, 1, 5, 0, 0]);                  // TEXTURE_NEW (render target, shader read)
      await cmd([6, t, 0, 0, 0, w, h, 1, 0, 0, bpr, 0, src]);                      // TEXTURE_WRITE
      await cmd([7, t, 0, 0, 0, w, h, 1, 0, 0, bpr, 0, dst]);                      // TEXTURE_READ: the surface's memory
      return { surface: dst, bpr };
    },
    async frame() { for (let i = 0; i < 50 && !frames.length; i++) { await new Promise((r) => setTimeout(r, 5)); await g.idle(); } return frames.shift(); } };
}
test.after(() => setTimeout(() => process.exit(process.exitCode ?? 0), 50));   // Dawn's instance keeps the process alive

test('half-float surfaces: every half in each channel, as the kernel copy path', async () => {
  const H = await host(), n = 256, halves = new (globalThis as any).Float16Array(Uint16Array.from({ length: 65536 }, (_, i) => i).buffer);
  for (const ch of [0, 1, 2]) {
    const px = new Uint16Array(n * n * 4);
    for (let i = 0; i < 65536; i++) { px[i * 4 + ch] = i; px[i * 4 + 3] = 0x3800; }   // alpha 0.5: shown opaque
    const { surface, bpr } = await H.texture(RGhA, n, n, px);
    assert.equal(H.g.present(surface, n, n, bpr, RGhA), true);
    const f = await H.frame();
    assert.deepEqual([f.w, f.h], [n, n]);
    for (let i = 0; i < 65536; i++) {
      const want = [0, 0, 0, 255]; want[2 - ch] = byte(halves[i]);
      if (want.some((v, k) => v !== f.px[i * 4 + k])) assert.fail(`channel ${ch}, half 0x${i.toString(16)} = ${halves[i]}: ${[...f.px.subarray(i * 4, i * 4 + 4)]} want ${want}`);
    }
  }
  assert.deepEqual(H.logs.filter((l) => /error/i.test(l)), []);
});
test('half-float pixels keep their places (distinct corners, not square)', async () => {
  const H = await host(), w = 100, h = 7, px = new (globalThis as any).Float16Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) px.set([x / 255, y / 255, (x + y) / 255, 1], (y * w + x) * 4);
  const { surface, bpr } = await H.texture(RGhA, w, h, px);
  assert.equal(H.g.present(surface, w, h, bpr, RGhA), true);
  const f = await H.frame();
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) assert.deepEqual([...f.px.subarray((y * w + x) * 4, (y * w + x) * 4 + 4)], [x + y, y, x, 255], `${x},${y}`);
});
test('8-bit surfaces are the bytes as they are', async () => {
  const H = await host(), w = 64, h = 32, px = Uint8Array.from({ length: w * h * 4 }, (_, i) => (i * 7) & 255);
  const { surface, bpr } = await H.texture(BGRA, w, h, px);
  assert.equal(H.g.present(surface, w, h, bpr, BGRA), true);
  assert.deepEqual((await H.frame()).px, px);
});
test('a texture of another format than the surface, or an unknown format, is left to the kernel', async () => {
  const H = await host(), w = 16, h = 16;
  const { surface, bpr } = await H.texture(BGRA, w, h, new Uint8Array(w * h * 4));
  assert.equal(H.g.present(surface, w, h, bpr * 2, RGhA), false);
  assert.equal(H.g.present(surface, w, h, bpr, 0x62336138), false);   // 'b3a8'
  assert.equal(H.g.present(surface + 4096, w, h, bpr, BGRA), false);
});
test('two textures on one surface: the one copied back last is shown', async () => {
  const H = await host(), w = 16, h = 16, fill = (v) => new Uint8Array(w * h * 4).fill(v);
  const a = await H.texture(BGRA, w, h, fill(0x11));
  await H.texture(BGRA, w, h, fill(0x22), a.surface);
  await H.cmd([7, 1, 0, 0, 0, w, h, 1, 0, 0, a.bpr, 0, a.surface]);   // the first one again
  assert.equal(H.g.present(a.surface, w, h, a.bpr, BGRA), true);
  assert.equal((await H.frame()).px[0], 0x11);
});
test('after it was shown: CPU reads see the GPU pixels, CPU writes are shown (half floats)', async () => {
  const H = await host(), w = 32, h = 8, px = new (globalThis as any).Float16Array(w * h * 4).fill(0.5);
  const { surface, bpr } = await H.texture(RGhA, w, h, px);
  const show = async () => { assert.equal(H.g.present(surface, w, h, bpr, RGhA), true); return (await H.frame()).px; };
  assert.equal((await show())[0], 128);
  // the GPU draws again: its copy back is skipped now
  const src = H.alloc(bpr * h); H.u8.set(new Uint8Array(new (globalThis as any).Float16Array(w * h * 4).fill(1).buffer), src);
  await H.cmd([6, 1, 0, 0, 0, w, h, 1, 0, 0, bpr, 0, src]);
  await H.cmd([7, 1, 0, 0, 0, w, h, 1, 0, 0, bpr, 0, surface]);
  const half = (o) => new (globalThis as any).Float16Array(H.u8.slice(o, o + 2).buffer)[0];
  assert.equal(half(surface), 0.5, 'the copy back was skipped');
  // a write lock without a read lock first: one pixel (four halves) changes, the rest stays the GPU's
  H.g.surfaceCpu(surface, bpr * h, 3);
  H.u8.set(new Uint8Array(new (globalThis as any).Float16Array([0, 0.25, 0, 1]).buffer), surface + 8 * 3);
  H.g.surfaceCpu(surface, bpr * h, 1);
  await H.g.idle();
  const p = await show();
  assert.deepEqual([...p.subarray(12, 16)], [0, 64, 0, 255]);
  assert.deepEqual([...p.subarray(0, 4)], [255, 255, 255, 255]);
  // a read lock: the memory is the merged picture
  H.g.surfaceCpu(surface, bpr * h, 0); await H.g.idle();
  assert.equal(half(surface), 1);
});
