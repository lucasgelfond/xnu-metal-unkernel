// The host GPU's state saved and loaded on a new device (host/gpustate.ts): the same guest memory and commands, drawn half before and half after, against one
// device throughout.   node --test tests/gpu/state.test.ts      XNU_GPU_STATE_MIB=N: also the time and size of N MiB of textures
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { createGpu } from '../../host/gpu.ts';
import { airwgsl, encode, metallib, root, str, f64, done } from './harness.ts';

const { create } = createRequire(path.resolve(process.env.XNU_WEBGPU_PKG ?? path.join(root, 'work/gpu-node/node_modules')) + '/')('webgpu');
const lib = metallib(path.join(root, 'tests/gpu/state.metal')), aw = airwgsl(), gpu = create([]);
const ARENA = 1 << 20, SURF = 100 << 20, MEM = 128 << 20;
async function machine(mem = new ArrayBuffer(MEM)) {
  const M: Record<string, any> = { mem, u8: new Uint8Array(mem), dv: new DataView(mem), logs: [], heap: 16 << 20, seq: 0n, pictures: [] };
  M.open = async () => { M.g = await createGpu({ gpu, memory: () => mem, airwgsl: aw, log: ((s) => { M.logs.push(s); }) as any, env: {}, onPixels: (p, w, h) => M.pictures.push([w, h, Buffer.from(p).toString('base64')]), pixelsMs: 0 }); };
  await M.open();
  M.alloc = (n) => { const p = M.heap; M.heap += Math.ceil(n / 256) * 256; return p; };
  M.put = (b) => { const p = M.alloc(b.length); M.u8.set(b, p); return p; };
  M.start = () => { M.dv.setUint32(ARENA, 0x4757324d, true); M.dv.setUint32(ARENA + 4, 1, true); M.g.submit(BigInt(ARENA), BigInt(SURF - ARENA), 0n, 2n); M.g.submit(BigInt(SURF), BigInt(MEM - SURF), 0n, 1n); };
  M.run = async (...cmds) => { const b = encode(cmds); M.g.submit(BigInt(M.put(b)), BigInt(b.length), BigInt(ARENA), ++M.seq); await M.g.idle(); await M.g.device.queue.onSubmittedWorkDone(); await new Promise((r) => setTimeout(r, 5)); };
  M.show = async (w, h) => { const n = M.pictures.length; assert.ok(M.g.present(SURF, w, h, w * 4, 0x42475241)); for (let i = 0; i < 100 && M.pictures.length === n; i++) await new Promise((r) => setTimeout(r, 10)); return M.pictures.at(-1); };
  M.problems = () => M.logs.filter((l) => !/host GPU|host arithmetic|process|scanout from/.test(l));
  return M;
}
const none = [0, 0, 0, 0, 1, 0, 1, 0, 15];
const pso = (id, vs, fs, fmt, depth = 0, stencil = 0) => [12, id, vs, fs, fmt ? 1 : 0, ...(fmt ? [fmt, 0, 0, 0, 1, 0, 1, 0, 15] : none), ...Array(7).fill(none).flat(), depth, stencil, 1, 0, 0];
const tex = (id, type, fmt, w, h, { d = 1, mips = 1, samples = 1, layers = 1, usage = 5, bh = 0, bpr = 0 } = {}) => [3, id, type, fmt, w, h, d, mips, samples, layers, usage, bh, bpr];
const k4 = (...v) => [23, 0, 0, (() => { const b = Buffer.from(new Float32Array(v).buffer); return Buffer.concat([(() => { const l = Buffer.alloc(8); l.writeBigUInt64LE(16n); return l; })(), b]); })()];
const kf = (...v) => [23, 1, 0, k4(...v)[3]];
const begin = (t, { load = 2, depth = 0, dload = 2, stencil = 0, sload = 2, level = 0, clearStencil = 0 } = {}) => (t ? [20, 1, t, level, 0, load, 1, ...[0, 0, 0, 0].map(f64), depth, dload, 1, f64(1), ...(stencil ? [stencil, sload, 1, clearStencil] : [])]
  : [20, 0, depth, dload, 1, f64(1), ...(stencil ? [stencil, sload, 1, clearStencil] : [])]);
const bytesOf = (n, s) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + (i >> 8) * 17 + s * 97) & 255);

async function before(M) {
  M.start();
  const L = M.put(lib);
  await M.run([15, 0, str('state (uid 0)')], [9, 1, L, lib.length, M.alloc(65536), 65536], ...['vs', 'grad', 'smp', 'lvl', 'inc'].map((n, i) => [10, 2 + i, 1, str(n), 0]),
    pso(10, 2, 3, 80), pso(11, 2, 4, 80), pso(12, 2, 5, 80), pso(13, 2, 3, 115), pso(14, 2, 3, 80, 252), pso(15, 2, 3, 80, 260, 260), [11, 16, 6], pso(17, 2, 3, 0, 252), pso(18, 2, 3, 0, 260, 260), pso(19, 2, 3, 70),
    [8, 30, 1, 1, 2, 2, 2, 2, 1, 0, (() => { const b = Buffer.alloc(8); return b; })(), (() => { const b = Buffer.alloc(8); b.writeFloatLE(32); return b; })(), 1],
    [13, 31, 1, 1], [13, 32, 3, 0], [13, 33, 7, 1, 1, 7, 0, 0, 2, 255, 255, 1, 7, 0, 0, 2, 255, 255], [13, 34, 7, 0, 1, 2, 0, 0, 0, 255, 0, 1, 2, 0, 0, 0, 255, 0]);
  await M.run([2, 1], [2, 2], [2, 3], [2, 4], [2, 5], [2, 6]);   // the library and its functions are released: the pipelines live
  M.b = { counter: M.alloc(4096) }; for (let i = 0; i < 1024; i++) M.dv.setUint32(M.b.counter + i * 4, i, true);
  const up = bytesOf(1 << 16, 1), src = M.put(up);
  M.src = src;
  await M.run([1, 40, 4096, M.b.counter], [40], [41, 16], [22, 2, 0, 40, 0], [42, 1024, 1, 1, 64, 1, 1], [44]);
  await M.run(tex(20, 2, 80, 64, 64), begin(20), [21, 10], k4(0, 0, .3, 0), kf(0, 0, .3, 0), [28, 3, 0, 3, 1, 0], [30],
    tex(21, 2, 115, 64, 64, { mips: 5 }), begin(21), [21, 13], k4(0, 0, .1, 0), kf(0, 0, .1, 0), [28, 3, 0, 3, 1, 0], [30], [55, 21],
    tex(22, 3, 70, 32, 16, { layers: 3 }), ...[0, 1, 2].map((s) => [6, 22, 0, 0, 0, 32, 16, 1, 0, s, 128, 0, src + s * 4096]), [5, 23, 22, 70, 2, 0, 1, 1, 1],
    tex(27, 7, 70, 8, 8, { d: 4 }), [6, 27, 0, 0, 0, 8, 8, 4, 0, 0, 32, 256, src + 20000], tex(28, 2, 130, 16, 16, { usage: 1 }), [6, 28, 0, 0, 0, 16, 16, 1, 0, 0, 32, 0, src + 30000],
    tex(29, 2, 10, 13, 7), [6, 29, 0, 0, 0, 13, 7, 1, 0, 0, 13, 0, src + 40000], tex(39, 2, 70, 16, 16, { usage: 5 }));   // (39: never written)
  await M.run([2, 22]);   // a view's parent is released
  await M.run(tex(24, 2, 252, 64, 64, { usage: 4 }), begin(0, { depth: 24 }), [21, 17], [33, 31], k4(0.1, 0.35, 0, 0), kf(0, 0, 0, 0), [28, 3, 0, 3, 1, 0], [30],
    tex(25, 2, 260, 64, 64, { usage: 4 }), begin(0, { depth: 25, stencil: 25 }), [21, 18], [33, 33], [35, 5, 5], k4(0.2, 0.3, 0, 0), kf(0, 0, 0, 0), [27, 0, 0, 40, 64], [28, 3, 0, 3, 1, 0], [30]);
  // a window's surface: drawn, copied back, shown (from then on only the GPU has it), drawn again
  await M.run(tex(50, 2, 80, 64, 64), begin(50), [21, 10], k4(0, 0, .5, 0), kf(0, 0, .5, 0), [28, 3, 0, 3, 1, 0], [30], [7, 50, 0, 0, 0, 64, 64, 1, 0, 0, 256, 0, SURF]);
  await M.show(64, 64);
  await M.run(begin(50, { load: 1 }), [21, 10], k4(0, 0, .8, 0), kf(0, 0, .8, 0), [27, 0, 0, 32, 64], [28, 3, 0, 3, 1, 0], [30], [7, 50, 0, 0, 0, 64, 64, 1, 0, 0, 256, 0, SURF]);
  // memory-backed (a linear surface texture), and a cast view of a texture
  M.lin = SURF + (1 << 20); M.u8.set(bytesOf(64 * 64 * 4, 9), M.lin);
  await M.run(tex(51, 2, 80, 64, 64, { bh: M.lin, bpr: 256 }), tex(52, 2, 70, 16, 16, { usage: 21 }), [6, 52, 0, 0, 0, 16, 16, 1, 0, 0, 64, 0, src + 100], [5, 53, 52, 73, 2, 0, 1, 0, 1]);
}
async function after(M) {
  const R = [], read = async (id, w, h, bpp, o: any = {}) => { const bpr = Math.ceil(w * bpp / 256) * 256, rows = o.rows ?? h, p = M.alloc(bpr * rows * (o.d ?? 1)); await M.run([7, id, 0, 0, 0, w, h, o.d ?? 1, o.level ?? 0, o.slice ?? 0, bpr, o.d ? bpr * rows : 0, p]); R.push([`${id} ${JSON.stringify(o)}`, Buffer.from(M.u8.slice(p, p + bpr * rows * (o.d ?? 1))).toString('base64')]); };
  R.push(['picture', (await M.show(64, 64))[2]]);
  await read(20, 64, 64, 4); for (let l = 0; l < 5; l++) await read(21, 64 >> l, 64 >> l, 8, { level: l });
  await read(23, 32, 16, 4); await read(27, 8, 8, 4, { d: 4 }); await read(28, 16, 16, 2, { rows: 4 }); await read(29, 13, 7, 1); await read(39, 16, 16, 4); await read(51, 64, 64, 4); await read(53, 16, 16, 4); await read(52, 16, 16, 4);
  // work on what was there: pipelines whose functions are gone, mips, a view of a released texture, depth and stencil tests, compute on a buffer
  await M.run(tex(60, 2, 80, 64, 64), begin(60), [21, 12], k4(0, 0, 0, 2.5), kf(0, 0, 0, 2.5), [24, 1, 0, 21], [25, 1, 0, 30], [28, 3, 0, 3, 1, 0], [30]); await read(60, 64, 64, 4);
  await M.run(begin(60), [21, 11], k4(0, 0, 0, 0), [24, 1, 0, 23], [25, 1, 0, 30], [28, 3, 0, 3, 1, 0], [30]); await read(60, 64, 64, 4);
  await M.run(begin(60, { depth: 24, dload: 1 }), [21, 14], [33, 32], k4(0.3, 0.1, .2, 0), kf(0, 0, .2, 0), [28, 3, 0, 3, 1, 0], [30]); await read(60, 64, 64, 4);
  await M.run(begin(60, { depth: 25, dload: 1, stencil: 25, sload: 1 }), [21, 15], [33, 34], [35, 5, 5], k4(0.4, 0, .2, 0), kf(0, 0, .2, 0), [28, 3, 0, 3, 1, 0], [30]); await read(60, 64, 64, 4);
  await M.run([40], [41, 16], [22, 2, 0, 40, 0], [42, 1024, 1, 1, 64, 1, 1], [44]); R.push(['counter', Buffer.from(M.u8.slice(M.b.counter, M.b.counter + 4096)).toString('base64')]);
  await M.run(begin(50, { load: 1 }), [21, 10], k4(0, 0, .2, 0), kf(0, 0, .2, 0), [27, 0, 32, 64, 16], [28, 3, 0, 3, 1, 0], [30], [7, 50, 0, 0, 0, 64, 64, 1, 0, 0, 256, 0, SURF]);
  R.push(['picture 2', (await M.show(64, 64))[2]]);
  M.g.surfaceCpu(SURF, 64 * 256, 0); await M.g.idle(); R.push(['surface read by the CPU', Buffer.from(M.u8.slice(SURF, SURF + 64 * 256)).toString('base64')]);
  M.u8.set(bytesOf(4096, 3), M.lin + 512); await M.run(begin(60), [21, 11], k4(0, 0, 0, 0), [24, 1, 0, 51], [25, 1, 0, 30], [28, 3, 0, 3, 1, 0], [30]); await read(60, 64, 64, 4);
  for (const id of [20, 21, 23, 24, 25, 50, 53, 52, 10, 30, 40]) await M.run([2, id]);
  return R;
}
// the state as a file would hold it: every blob in order, compressed
const collect = async (s) => { const all = [...s.blobs]; for await (const b of s.textures()) all.push(b); return all; };
const asLoaded = (s, all) => ({ json: String(Buffer.from(s.json)), blob: (i) => new Uint8Array(zlib.zstdDecompressSync(zlib.zstdCompressSync(all[i]))) });

test('saved, loaded on a new device, continued: the same pictures and bytes', async () => {
  const A = await machine(), B = await machine();
  await before(A); await before(B);
  const pic = (await B.show(64, 64))[2];
  const s = await B.g.save();
  assert.equal(s.refused, undefined);
  const all = await collect(s);
  console.log(`  ${s.textureCount} textures, ${s.textureBytes} bytes of them, json ${s.json.length}, blobs ${all.length} (${all.reduce((a, b) => a + b.length, 0)} bytes), ${s.ms.toFixed(0)} ms; census ${JSON.stringify(B.g.census())}`);
  const old = B.g, kept = asLoaded(s, all);
  await A.show(64, 64);
  await B.open();
  await B.g.load(kept);
  old.device.destroy();
  const again = await B.g.save();
  { const x = JSON.parse(again.json), y = JSON.parse(s.json); for (let i = 0; i < Math.max(x.graph.nodes.length, y.graph.nodes.length); i++) assert.deepEqual(x.graph.nodes[i], y.graph.nodes[i], `node ${i}`); }
  assert.equal(again.json, s.json, 'saved again: the same graph');
  const all2 = await collect(again);
  assert.ok(all2.length === all.length && all2.every((b, i) => Buffer.from(b).equals(Buffer.from(all[i]))), 'and the same bytes');
  assert.equal((await B.show(64, 64))[2], pic, 'the picture right after the load');
  await A.show(64, 64);
  const a = await after(A), b = await after(B);
  assert.equal(a.length, b.length);
  const different = a.filter(([n, x], i) => x !== b[i][1]).map(([n]) => n);
  assert.deepEqual(different, []);
  assert.ok(new Set(a.map(([, x]) => x)).size > 20, 'the results are not all alike');
  assert.deepEqual(B.problems(), A.problems());
  assert.deepEqual(A.problems(), []);
});
test('what cannot be saved is refused', async () => {
  const M = await machine(); await before(M);
  await M.run(tex(70, 4, 80, 16, 16, { samples: 4, usage: 5 }));
  assert.equal((await M.g.save()).refused, undefined, 'a multisampled texture nobody drew to');
  await M.run([20, 1, 70, 0, 0, 2, 1, ...[1, 0, 0, 1].map(f64), 0, 0, 0, f64(1)], [30]);
  assert.match((await M.g.save()).refused, /multisampled/);
});
test('another GPU is refused', async () => {
  const M = await machine(); await before(M);
  const s = await M.g.save(), all = await collect(s), N = await machine();
  const j = JSON.parse(s.json); j.facts = { ...j.facts, other: 1 };
  await assert.rejects(N.g.load({ ...asLoaded(s, all), json: JSON.stringify(j) }), /another GPU/);
});
if (process.env.XNU_GPU_STATE_MIB) test('size and time', async () => {
  const M = await machine(); M.start(); const n = Math.ceil(Number(process.env.XNU_GPU_STATE_MIB) / 4), src = M.alloc(4 << 20); for (let i = 0; i < 4 << 20; i++) M.u8[src + i] = (i >> 6) * 37 + (Math.random() < 0.05 ? i : 0);
  for (let i = 0; i < n; i += 32) await M.run(...Array.from({ length: Math.min(32, n - i) }, (_, k) => [tex(100 + i + k, 2, 80, 1024, 1024), [6, 100 + i + k, 0, 0, 0, 1024, 1024, 1, 0, 0, 4096, 0, src]]).flat());
  let t = performance.now(); const s = await M.g.save(), all = await collect(s), tr = performance.now() - t; t = performance.now(); const z = all.map((b) => zlib.zstdCompressSync(b, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 } })); const tz = performance.now() - t;
  const N = await machine(M.mem); const l = await N.g.load({ json: s.json, blob: (i) => new Uint8Array(zlib.zstdDecompressSync(z[i])) });
  console.log(`  ${n * 4} MiB of textures: read back in ${tr.toFixed(0)} ms, zstd -1 ${tz.toFixed(0)} ms -> ${(z.reduce((a, b) => a + b.length, 0) / 2 ** 20).toFixed(0)} MiB, made again in ${l.ms.toFixed(0)} ms`);
});
done(test);
