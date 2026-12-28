// Pixels of AirWgsl's WGSL on the host GPU path against the Mac's own Metal, for shader features whose lowering
// this project added or changed (third_party/AirWgsl/patches/0002-gaps.patch): the same MSL (shaders.metal), drawn
// by Metal (shaders-native.m) and, as a metallib, by host/gpu.ts on Dawn. macOS with clang; no boot.
//   node --test tests/gpu/shaders.test.ts      (XNU_AIRWGSL: the wasm; XNU_WEBGPU_PKG: Dawn's node_modules)
// Known differences are listed as such and must stay differences (a fix must move them up).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createGpu } from '../../host/gpu.ts';
import { checkModule } from '../../gpu/metal2webgpu/airwgsl-js/source-id.ts';

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.join(here, '..', '..'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shaders-'));
const { create, globals } = createRequire(path.resolve(process.env.XNU_WEBGPU_PKG ?? path.join(root, 'work/gpu-node/node_modules')) + '/')('webgpu');
Object.assign(globalThis, globals);
const airwgsl = checkModule(process.env.XNU_AIRWGSL ?? path.join(root, 'work/m2w/target-js/wasm32-unknown-unknown/release/airwgsl_js.wasm'));
const cc = (src, out, ...f) => execFileSync('clang', ['-fobjc-arc', '-O1', ...f, '-framework', 'Foundation', '-o', path.join(dir, out), src], { stdio: ['ignore', 'inherit', 'ignore'] });
cc(path.join(here, 'shaders-native.m'), 'native', '-framework', 'Metal');
cc(path.join(root, 'gpu/metal2webgpu/tools/msl2metallib.m'), 'msl2metallib');
const src = path.join(here, 'shaders.metal'), lib = path.join(dir, 's.metallib');
execFileSync(path.join(dir, 'msl2metallib'), [src, lib]);
// levels of noise, each unlike the others
const levels = [8, 4, 2, 1].map((w, k) => Uint8Array.from({ length: w * w * 4 }, (_, i) => ((i + 1) * 2654435761 >>> (8 + k)) & 255));
fs.writeFileSync(path.join(dir, 't.raw'), Buffer.concat(levels));

const NEAR = 0, LIN = 1, MIP = { none: 0, near: 1, lin: 2 }, EDGE = 0, REPEAT = 2, ZERO = 4;   // MTLSamplerDescriptor's numbers
//    function, min, mag, mip, address, normalized coordinates, largest difference allowed (of 1.0, or of a larger value; null: known to differ)
const CASES: [string, number, number, number, number, number, number | null][] = [
  ['pc', NEAR, NEAR, 0, EDGE, 1, 0], ['pch', NEAR, NEAR, 0, EDGE, 1, 0],
  ['norm', LIN, LIN, MIP.none, EDGE, 1, 1 / 200], ['norm', LIN, LIN, MIP.none, REPEAT, 1, 1 / 200], ['norm', NEAR, NEAR, MIP.none, ZERO, 1, 0],
  ['norm', LIN, LIN, MIP.none, ZERO, 1, 1 / 200],
  ['pixel', NEAR, NEAR, MIP.none, EDGE, 0, 0], ['pixel', LIN, LIN, MIP.none, EDGE, 0, 1 / 200], ['pixel', LIN, LIN, MIP.none, ZERO, 0, 1 / 200],
  ['half4t', LIN, LIN, MIP.none, ZERO, 1, 1 / 200], ['rd', NEAR, NEAR, 0, EDGE, 1, 0],
  ['lvl0', LIN, LIN, MIP.lin, ZERO, 1, 1 / 200], ['lvl1', LIN, LIN, MIP.near, ZERO, 1, 1 / 200], ['lvl1', LIN, LIN, MIP.lin, EDGE, 1, 1 / 200],
  ['cpixel', NEAR, NEAR, 0, EDGE, 1, 1 / 200], ['crepeat', NEAR, NEAR, 0, EDGE, 1, 1 / 200],
  ...['ma', 'mp', 'mn', 'mt', 'mh', 'mc', 'md'].map((f): [string, number, number, number, number, number, number] => [f, NEAR, NEAR, 0, EDGE, 1, 1 / 200]),
  ['lvlh', LIN, LIN, MIP.lin, ZERO, 1, 1 / 200], ['mini', LIN, LIN, MIP.lin, ZERO, 1, 1 / 200],   // (fetched: between levels, an implicit level)
];
const want = execFileSync(path.join(dir, 'native'), [src, path.join(dir, 't.raw')], { input: CASES.map((c) => c.slice(0, 6).join(' ')).join('\n') + '\n', maxBuffer: 1 << 26 });

const mem = new ArrayBuffer(64 << 20), dv = new DataView(mem), u8 = new Uint8Array(mem), A = 1 << 20, logs = [];
dv.setUint32(A, 0x4757324d, true); dv.setUint32(A + 4, 1, true);
let heap = A + 4096, seq = 0n, ids = 100;
const alloc = (n) => { const p = heap; heap += Math.ceil(n / 256) * 256; return p; };
const stored = new Map(), recipes = [], refused = [];   // the caches of a run: translations and pipelines
const cache = { get: (k) => stored.get(k), set: (k, v) => stored.set(k, v), recipes: () => recipes, keepRefused: (k, req, air) => refused.push([k, req.length, air.length]), recordPipeline: (t) => recipes.push(t) };
const g = await createGpu({ gpu: create([]), memory: () => mem, airwgsl, log: ((s) => { logs.push(s); }) as any, env: process.env, cache });
g.submit(0n, BigInt(mem.byteLength), 0n, 1n);   // all of memory is the test's, as a surface is (host/gpu.ts memoryRange)
const u64 = (x) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(x)); return b; };
const f64 = (x) => { const b = Buffer.alloc(8); b.writeDoubleLE(x); return b; };
const f32 = (x) => { const b = Buffer.alloc(8); b.writeFloatLE(x); return b; };   // a float has an 8-byte word (m2w_guest.c putf)
const str = (s) => { const b = Buffer.from(s); return Buffer.concat([u64(b.length), b, Buffer.alloc((8 - b.length % 8) % 8)]); };
async function cmd(...cmds) {
  const b = Buffer.concat(cmds.map(([op, ...f]) => { const body = Buffer.concat(f.map((x) => (Buffer.isBuffer(x) ? x : u64(x)))), h = Buffer.alloc(8); h.writeUInt32LE(op, 0); h.writeUInt32LE(8 + body.length, 4); return Buffer.concat([h, body]); }));
  const p = alloc(b.length); u8.set(b, p); const errs = dv.getBigUint64(A + 24, true), n = logs.length;
  g.submit(BigInt(p), BigInt(b.length), BigInt(A), ++seq); await g.idle(); await g.device.queue.onSubmittedWorkDone();
  const bad = logs.slice(n).filter((l) => /error|refused|op \d/i.test(l));
  assert.ok(dv.getBigUint64(A + 24, true) === errs && !bad.length, bad.join('\n'));
}
const put = (b) => { const p = alloc(b.length); u8.set(b, p); return p; };
const bytes = fs.readFileSync(lib), reply = alloc(65536);
await cmd([9, 1, put(bytes), bytes.length, reply, 65536], [10, 2, 1, str('vs'), 0], [3, 3, 2, 70, 8, 8, 1, 4, 1, 1, 1, 0, 0]);
for (const [k, l] of levels.entries()) { const w = 8 >> k; await cmd([6, 3, 0, 0, 0, w, w, 1, k, 0, w * 4, 0, put(l)]); }
test.after(() => { fs.rmSync(dir, { recursive: true, force: true }); setTimeout(() => process.exit(process.exitCode ?? 0), 50); });
for (const [k, [fn, mn, mg, mp, ad, nc, tol]] of CASES.entries()) {
  test(`${fn} min ${mn} mag ${mg} mip ${mp} address ${ad} ${nc ? 'normalized' : 'pixel'}${tol === null ? ' (known difference)' : ''}`, async () => {
    const [f, s, p, t] = [ids++, ids++, ids++, ids++], out = alloc(16 * 16 * 16);
    const color = [125, 0, 0, 0, 1, 0, 1, 0, 15], none = [0, 0, 0, 0, 1, 0, 1, 0, 15];
    await cmd([10, f, 1, str(fn), 0], [8, s, mn, mg, mp, ad, ad, ad, 1, 0, f32(0), f32(1000), nc], [3, t, 2, 125, 16, 16, 1, 1, 1, 1, 4, 0, 0],
      [12, p, 2, f, 1, ...color, ...Array(7).fill(none).flat(), 0, 0, 1, 0, 0],
      [20, 1, t, 0, 0, 2, 1, f64(0), f64(0), f64(0), f64(0), 0, 0, 0, f64(1)], [21, p], [24, 1, 0, 3], [25, 1, 0, s], [28, 3, 0, 3, 1, 0], [30],
      [7, t, 0, 0, 0, 16, 16, 1, 0, 0, 256, 0, out]);
    const a = new Float32Array(want.buffer.slice(want.byteOffset + k * 4096, want.byteOffset + (k + 1) * 4096)), b = new Float32Array(mem.slice(out, out + 4096));
    let worst = 0, at = 0;
    for (let i = 0; i < 1024; i++) { const d = Math.abs(a[i] - b[i]) / Math.max(1, Math.abs(a[i])); if (!(d <= worst)) { worst = d; at = i; } }
    const say = `largest difference ${worst.toFixed(4)} at pixel ${(at >> 2) % 16},${at >> 6} channel ${at & 3}: Metal ${a[at]}, host ${b[at]}`;
    if (tol === null) assert.ok(worst > 1 / 200, `no longer differs (${say}): move it up`);
    else assert.ok(worst <= tol, say);
  });
}

// textures over guest memory (newTextureWithDescriptor:offset:bytesPerRow:, IOSurfaces): what the CPU put there is what
// a draw samples, each time (WindowServer's window backings: the login screen's logo and progress bar, 84x103 RG8 and
// 234x18 BGRA8), and what a shader writes is in the memory afterwards
async function drawRead(tex, w, h) {
  const [f, p, t] = [ids++, ids++, ids++], bpr = Math.ceil(w * 16 / 256) * 256, out = alloc(bpr * h);
  const color = [125, 0, 0, 0, 1, 0, 1, 0, 15], none = [0, 0, 0, 0, 1, 0, 1, 0, 15];
  await cmd([10, f, 1, str('rd1'), 0], [3, t, 2, 125, w, h, 1, 1, 1, 1, 4, 0, 0], [12, p, 2, f, 1, ...color, ...Array(7).fill(none).flat(), 0, 0, 1, 0, 0],
    [20, 1, t, 0, 0, 2, 1, f64(0), f64(0), f64(0), f64(0), 0, 0, 0, f64(1)], [21, p], [24, 1, 0, tex], [28, 3, 0, 3, 1, 0], [30],
    [7, t, 0, 0, 0, w, h, 1, 0, 0, bpr, 0, out]);
  return (x, y, c) => Math.round(dv.getFloat32(out + y * bpr + x * 16 + c * 4, true) * 255);
}
for (const [name, fmt, w, h, bpp, order] of [['rg8unorm', 30, 84, 103, 2, [0, 1]], ['bgra8unorm', 80, 234, 18, 4, [2, 1, 0, 3]]] as [string, number, number, number, number, number[]][]) {
  for (const view of [false, true]) {
    test(`a ${name} texture over guest memory is sampled as the memory is now${view ? ', through a view' : ''}`, async () => {
      const t = ids++, v = ids++, bpr = Math.ceil(w * bpp / 256) * 256, at = alloc(bpr * h);
      await cmd([3, t, 2, fmt, w, h, 1, 1, 1, 1, 1, at, bpr], ...(view ? [[5, v, t, fmt, 2, 0, 1, 0, 1]] : []));
      for (const seed of [3, 91]) {   // the second time: the CPU drew again
        for (let y = 0; y < h; y++) for (let x = 0; x < w * bpp; x++) u8[at + y * bpr + x] = (x * 7 + y * 13 + seed) & 255;
        const px = await drawRead(view ? v : t, w, h);
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) order.forEach((c, k) =>
          assert.equal(px(x, y, c), u8[at + y * bpr + x * bpp + k], `seed ${seed} pixel ${x},${y} channel ${c}`));
      }
    });
  }
}
test('a shader write to a texture over guest memory is in the memory afterwards', async () => {
  const [f, p, t] = [ids++, ids++, ids++], at = alloc(256 * 16);
  await cmd([3, t, 2, 70, 16, 16, 1, 1, 1, 1, 3, at, 256], [10, f, 1, str('wr'), 0], [11, p, f],
    [40], [41, p], [24, 2, 0, t], [42, 16, 16, 1, 16, 16, 1], [44]);
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) assert.deepEqual([...u8.subarray(at + y * 256 + x * 4, at + y * 256 + x * 4 + 4)], [x, y, 255, 255], `${x},${y}`);
});

// framebuffer fetch ([[color(0)]]): WebGPU has none, each primitive draws from a snapshot of the target (gpu.mjs)
for (const [name, fmt] of [['rgba16float', 115], ['rgba32float', 125], ['bgra8unorm', 80]]) {
  test(`framebuffer fetch into ${name}: overlapping primitives, instances, strips, indices, scissor`, async () => {
    const [f, vs3, vsq, p3, pq, t, ib, vb] = Array.from({ length: 8 }, () => ids++), W = 16, bpp = { 115: 8, 125: 16, 80: 4 }[fmt], out = alloc(256 * W);
    const color = [fmt, 0, 0, 0, 1, 0, 1, 0, 15], none = [0, 0, 0, 0, 1, 0, 1, 0, 15];
    const rp = (id, vs) => [12, id, vs, f, 1, ...color, ...Array(7).fill(none).flat(), 0, 0, 1, 0, 0];
    const ix = alloc(64), vx = alloc(256);
    [0, 0, 0, 0, 1, 2, 3, 4, 5].forEach((v, i) => dv.setUint16(ix + i * 2, v, true));   // the draw starts at byte 6
    [-1, -1, 1, -1, -1, 1, 1, 1].forEach((v, i) => dv.setFloat32(vx + i * 4, v, true));  // a strip: the whole target once
    await cmd([10, f, 1, str('fetch'), 0], [10, vs3, 1, str('vs3'), 0], [10, vsq, 1, str('vsq'), 0], [3, t, 2, fmt, W, W, 1, 1, 1, 1, 5, 0, 0], rp(p3, vs3), rp(pq, vsq),
      [1, ib, 64, ix], [1, vb, 256, vx],
      [20, 1, t, 0, 0, 2, 1, f64(0), f64(0), f64(0), f64(0), 0, 0, 0, f64(1)],
      [21, p3], [28, 3, 0, 6, 2, 0],                       // 2 triangles x 2 instances, each over everything
      [29, 3, 6, 0, ib, 6, 1, 0, 0],                       // 2 more, indexed
      [21, pq], [22, 0, 0, vb, 0], [28, 4, 0, 4, 1, 0],    // a strip: once per pixel
      [27, 4, 0, 4, W], [28, 4, 0, 4, 1, 0],               // and once more in columns 4 to 7
      [30], [7, t, 0, 0, 0, W, W, 1, 0, 0, 256, 0, out]);
    const px = (x, y) => [0, 1, 2, 3].map((c) => fmt === 115 ? new (globalThis as any).Float16Array(mem, out + y * 256 + x * 8, 4)[c] : fmt === 125 ? dv.getFloat32(out + y * 256 + x * 16 + c * 4, true)
      : u8[out + y * 256 + x * 4 + [2, 1, 0, 3][c]] / 255);
    for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) {
      const n = x >= 4 && x < 8 ? 8 : 7, want = [1, 0.5, 0.25, 1].map((v) => v * (1 - 2 ** -n));
      px(x, y).forEach((v, c) => assert.ok(Math.abs(v - want[c]) <= (fmt === 80 ? 2 / 255 : 1e-3), `${x},${y} channel ${c}: ${v} want ${want[c]} (${n} layers)`));
    }
    void bpp;
  });
}

test('what went wrong is reported for the process it was in; identical libraries are shared', async () => {
  const B = 2 << 20, n = logs.length; heap = Math.max(heap, B + 4096);   // a second process
  dv.setUint32(B, 0x4757324d, true); dv.setUint32(B + 4, 1, true);
  const raw = async (...cmds) => {
    const b = Buffer.concat(cmds.map(([op, ...f]) => { const body = Buffer.concat(f.map((x) => (Buffer.isBuffer(x) ? x : u64(x)))), h = Buffer.alloc(8); h.writeUInt32LE(op, 0); h.writeUInt32LE(8 + body.length, 4); return Buffer.concat([h, body]); }));
    const p = alloc(b.length); u8.set(b, p); g.submit(BigInt(p), BigInt(b.length), BigInt(B), ++seq); await g.idle(); await g.device.queue.onSubmittedWorkDone(); await new Promise((r) => setTimeout(r, 20));
  };
  const shared = g.stats.librariesShared;
  await raw([15, 0, str('77 Other (uid 0)')], [9, 1, put(bytes), bytes.length, reply, 65536], [10, 2, 1, str('vs'), 0]);
  assert.equal(g.stats.librariesShared, shared + 1);
  await raw([3, 5, 2, 70, 8, 8, 1, 1, 1, 1, 5, 0, 0], [20, 1, 5, 0, 0, 2, 1, f64(0), f64(0), f64(0), f64(0), 0, 0, 0, f64(1)], [27, 0, 0, 99, 99], [30]);   // a scissor outside the target
  await raw([22, 0, 0, 9, 0]);                                                                                                                      // an argument outside an encoder
  const rep = g.report().split('\n'), i = rep.findIndex((l) => l.includes('77 Other'));
  assert.ok(i >= 0 && /"droppedBatches":1\b/.test(rep[i]), rep.join('\n'));
  assert.ok(rep.some((l) => /problem x1: WebGPU error/.test(l)) && rep.some((l) => /outside an encoder/.test(l)), rep.join('\n'));
  assert.ok(rep.filter((l) => /report: \S/.test(l) && !l.includes('77 Other') && l.includes('batches')).every((l) => /"droppedBatches":0\b/.test(l)), rep.join('\n'));
  assert.ok(logs.slice(n).some((l) => l.startsWith('[gpu] 77 Other (uid 0): WebGPU error')), logs.slice(n).join('\n'));
});

test('the host\'s arithmetic passed the self-test (or XNU_GPU_MATH=exact asks for soft float)', () => {
  const l = logs.filter((x) => x.includes('host arithmetic'));
  if (process.env.XNU_GPU_MATH === 'exact') assert.deepEqual(l, []);
  else assert.match(l[0] ?? 'nothing said', /host arithmetic: native/);
});
test('a new pipeline is compiled in the background: the doorbell does not wait, batches stay in order', async () => {
  const [f, p, t] = [ids++, ids++, ids++], out = [alloc(4096), alloc(4096)], color = [70, 0, 0, 0, 1, 0, 1, 0, 15], none = [0, 0, 0, 0, 1, 0, 1, 0, 15];
  const enc = (...cmds): [bigint, bigint] => { const b = Buffer.concat(cmds.map(([op, ...x]) => { const body = Buffer.concat(x.map((y) => (Buffer.isBuffer(y) ? y : u64(y)))), h = Buffer.alloc(8); h.writeUInt32LE(op, 0); h.writeUInt32LE(8 + body.length, 4); return Buffer.concat([h, body]); })); return [BigInt(put(b)), BigInt(b.length)]; };
  // (the constant in a new function name's stead: a pipeline not made before, its format is new to this function)
  const a = enc([10, f, 1, str('mp'), 0], [3, t, 2, 70, 16, 16, 1, 1, 1, 1, 4, 0, 0], [12, p, 2, f, 1, ...color, ...Array(7).fill(none).flat(), 0, 0, 1, 0, 0],
    [20, 1, t, 0, 0, 2, 1, f64(0), f64(0), f64(0), f64(0), 0, 0, 0, f64(1)], [21, p], [24, 1, 0, 3], [28, 3, 0, 3, 1, 0], [30], [7, t, 0, 0, 0, 16, 16, 1, 0, 0, 256, 0, out[0]]);
  const b = enc([20, 1, t, 0, 0, 2, 1, f64(1), f64(0), f64(0), f64(1), 0, 0, 0, f64(1)], [30], [7, t, 0, 0, 0, 16, 16, 1, 0, 0, 256, 0, out[1]]);
  const waits = g.stats.pipelineWaits, s0 = seq;
  g.submit(...a, BigInt(A), ++seq); g.submit(...b, BigInt(A), ++seq);
  assert.ok(dv.getBigUint64(A + 16, true) <= s0 && g.busy(), 'the submit waited for the pipeline');
  await g.idle();
  assert.equal(dv.getBigUint64(A + 16, true), seq);
  assert.equal(g.stats.pipelineWaits, waits + 1);
  assert.ok(u8.subarray(out[0], out[0] + 64).some((x) => x && x !== 255), 'the first batch drew');
  assert.deepEqual([...u8.subarray(out[1], out[1] + 4)], [255, 0, 0, 255]);
});
test('a second run makes its pipelines ahead, from the first one\'s cache', async () => {
  const mem2 = new ArrayBuffer(1 << 20);
  const h = await createGpu({ gpu: create([]), memory: () => mem2, airwgsl, log: () => {}, env: process.env, cache });
  h.submit(0n, BigInt(mem2.byteLength), 0n, 1n);   // all of memory is the test's, as a surface is (host/gpu.ts memoryRange)
  await h.warmed;
  assert.equal(h.stats.warmed, new Set(recipes).size);
  assert.ok(h.stats.warmed > 20 && h.stats.pipelines === h.stats.warmed, JSON.stringify(h.stats));
});
test('what is refused is kept to look at', async () => {
  const [f, p, t] = [ids++, ids++, ids++], color = [70, 0, 0, 0, 1, 0, 1, 0, 15], none = [0, 0, 0, 0, 1, 0, 1, 0, 15];
  await assert.rejects(cmd([10, f, 1, str('rog'), 0], [3, t, 2, 70, 16, 16, 1, 1, 1, 1, 4, 0, 0], [12, p, 2, f, 1, ...color, ...Array(7).fill(none).flat(), 0, 0, 1, 0, 0],
    [20, 1, t, 0, 0, 2, 1, f64(0), f64(0), f64(0), f64(0), 0, 0, 0, f64(1)], [21, p], [28, 3, 0, 3, 1, 0], [30]));
  assert.equal(refused.length, 1);
  assert.ok(refused[0][1] > 100 && refused[0][2] > 1000);
});
