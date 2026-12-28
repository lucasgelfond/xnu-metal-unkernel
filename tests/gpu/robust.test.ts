// host/gpu.ts's executor against the ways a guest's commands do not fit WebGPU, by class and not by shader: object
// lifetimes, refused resources, one resource read and written in a pass or a dispatch, resources that share memory, empty argument slots,
// and the account of what was not done. Protocol batches on Dawn; no boot.
//   node --test tests/gpu/robust.test.ts      (macOS with clang; XNU_AIRWGSL, XNU_WEBGPU_PKG)
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { host, metallib, root, str, u64, f64, done } from './harness.ts';

const lib = metallib(path.join(root, 'tests/gpu/robust.metal'));
const saved = [];
const H = await host({ cache: { get: () => undefined, set() {}, keepDrop: (name, json) => saved.push([name, JSON.parse(json)]) } });
const P = H.process(1 << 20, '7 Test (uid 0)'), { run, begin, pipeline } = P;
await P.hello();
const LIB = 1, F: Record<string, number> = {};
await run([9, LIB, H.put(lib), lib.length, H.alloc(65536), 65536]);
for (const [i, n] of ['vs', 'rd', 'more', 'smp', 'buf', 'lvl', 'cube', 'arr', 'count', 'seen', 'fill', 'inc', 'tinc', 'crd', 'one', 'vol'].entries()) { F[n] = 10 + i; await run([10, F[n], LIB, str(n), 0]); }
const PIPE = {};
const pipe = async (fs, fmt = 125) => { const k = `${fs} ${fmt}`; if (!PIPE[k]) { PIPE[k] = H.id(); await run(pipeline(PIPE[k], F.vs, F[fs], fmt)); } return PIPE[k]; };
const kernel = async (n) => { const k = `k ${n}`; if (!PIPE[k]) { PIPE[k] = H.id(); await run([11, PIPE[k], F[n]]); } return PIPE[k]; };
const tex = (id, w = 16, h = 16, fmt = 125, usage = 5, back = [0, 0], mips = 1, layers = 1, type = 2) => [3, id, type, fmt, w, h, 1, mips, 1, layers, usage, ...back];
const DRAW = [28, 3, 0, 3, 1, 0], END = [30];
// float pixels of a 16-wide rgba32float texture (level, slice)
async function pixels(t, w = 16, h = 16, level = 0, slice = 0) {
  const out = H.alloc(256 * h);
  await run([7, t, 0, 0, 0, w, h, 1, level, slice, 256, 0, out]);
  return (x, y, c = 0) => H.dv.getFloat32(out + y * 256 + x * 16 + c * 4, true);
}
const all = (px, want, w = 16, h = 16) => { for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) assert.ok(Math.abs(px(x, y) - want) < 1e-5, `${x},${y}: ${px(x, y)} want ${want}`); };
const clean = () => assert.deepEqual(P.problems(), []);
const count = (k) => H.drops()[k] ?? 0;
async function fillTex(t, v, w = 16, h = 16) { await run([20, 1, t, 0, 0, 2, 1, f64(v), f64(v), f64(v), f64(v), 0, 0, 0, f64(1)], END); }
clean();

// ---- lifetime
test('released and used right after (recorded before): still there, counted; later: refused with what it was', async () => {
  const [t, o] = [H.id(), H.id()], rd = await pipe('rd');
  await run(tex(t), tex(o)); await fillTex(t, 0.5);
  const late = count('late');
  await run([2, t], begin(o), [21, rd], [24, 1, 0, t], DRAW, END);          // the release goes ahead of the batch's commands
  all(await pixels(o), 0.5); clean();
  assert.equal(count('late'), late + 1);
  for (let i = 0; i < 12; i++) await run();
  await run(begin(o), [21, rd], [24, 1, 0, t], DRAW, END);
  assert.match(P.problems().join('\n'), new RegExp(`no texture ${t}: a texture \\(16x16 RGBA32Float\\) released in batch`));
  all(await pixels(o), 0);                                                  // and the draw ran with an empty slot
});
test('an id that never was, one of another kind, one made twice', async () => {
  const t = H.id();
  await run([2, 999999]); assert.match(P.problems().join(), /release of 999999: never made by this process/);
  await run([24, 1, 0, t], [20, 1, F.vs, 0, 0, 2, 1, f64(0), f64(0), f64(0), f64(0), 0, 0, 0, f64(1)], END);
  assert.match(P.problems().join('\n'), /is a function \(vs\), not a texture/);
  const before = count('lifetime');
  await run(tex(t)); await run(tex(t)); assert.equal(count('lifetime'), before + 1);
  await fillTex(t, 0.75); all(await pixels(t), 0.75); P.problems();
});
test('a view keeps its texture: the parent released long ago', async () => {
  const [t, v, o] = [H.id(), H.id(), H.id()];
  await run(tex(t), [5, v, t, 125, 2, 0, 1, 0, 1], tex(o)); await fillTex(t, 0.5); await run([2, t]);
  for (let i = 0; i < 20; i++) await run();
  await run(begin(o), [21, await pipe('rd')], [24, 1, 0, v], DRAW, END);
  all(await pixels(o), 0.5); clean();
  await run([2, v]); for (let i = 0; i < 12; i++) await run(); clean();
});
test("another process's ids, and a new process in a dead one's arena", async () => {
  const t = H.id(), Q = H.process(8 << 20, '8 Other (uid 0)');
  await run(tex(t)); await Q.hello();
  await Q.run([20, 1, t, 0, 0, 2, 1, f64(0), f64(0), f64(0), f64(0), 0, 0, 0, f64(1)], END);
  assert.match(Q.problems().join('\n'), new RegExp(`8 Other.*no texture ${t}: never made by this process`)); P.problems();
  await Q.run(tex(t)); await Q.run([15, 0, str('9 Third (uid 0)')], [2, t]);
  assert.match(Q.problems().join('\n'), /9 Third.*never made by this process/); P.problems();
});

// ---- refused resources
test('a texture that cannot be: refused once with the reason, its uses run without it and are counted', async () => {
  const [t, o] = [H.id(), H.id()], f0 = count('format'), b0 = count('binding');
  await run(tex(t, 16, 16, 240), tex(o));
  assert.match(P.problems().join('\n'), /texture \d+ \(16x16 GBGR422\): 4:2:2 video texels/);
  await run([6, t, 0, 0, 0, 16, 16, 1, 0, 0, 64, 0, H.alloc(4096)], begin(o, 2, [0.5, 0.5, 0.5, 0.5]), [21, await pipe('more')], [24, 1, 0, t], DRAW, END);
  all(await pixels(o), 0.25);                                              // zeros were read
  assert.equal(count('format'), f0 + 2); assert.equal(count('binding'), b0 + 1); P.problems();   // (bound though refused; the empty slot it leaves reads zero)
  await run([20, 1, t, 0, 0, 2, 1, f64(0), f64(0), f64(0), f64(0), 0, 0, 0, f64(1)], [21, await pipe('rd')], DRAW, DRAW, END);
  assert.equal(P.problems().filter((l) => /GBGR422/.test(l)).length, 1);   // the pass, once; its draws are counted
  assert.ok(count('pass') >= 2);
  await fillTex(o, 1); all(await pixels(o), 1); clean();                   // and the next pass is untouched
});

test('RGBA16Unorm (the desktop asked for it): written, sampled, drawn into, read back', async () => {
  const [t, o] = [H.id(), H.id()], src = H.alloc(256 * 16), dst = H.alloc(256 * 16), m = new Uint16Array(H.mem);
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) for (let c = 0; c < 4; c++) m[(src + y * 256 + x * 8 + c * 2) / 2] = c === 3 ? 65535 : (x * 16 + y) * 200 + c * 4000;
  await run(tex(t, 16, 16, 110, 7), tex(o), [6, t, 0, 0, 0, 16, 16, 1, 0, 0, 256, 0, src]);
  await run(begin(o), [21, await pipe('rd')], [24, 1, 0, t], DRAW, END); clean();
  const px = await pixels(o);
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) assert.ok(Math.abs(px(x, y, 1) - ((x * 16 + y) * 200 + 4000) / 65535) < 5e-4, `${x},${y}`);
  await run(begin(t), [21, await pipe('rd', 110)], [24, 1, 0, o], DRAW, END, [7, t, 0, 0, 0, 16, 16, 1, 0, 0, 256, 0, dst]); clean();
  for (let k = 0; k < 16 * 8; k += 2) assert.ok(Math.abs(m[(dst + 5 * 256 + k) / 2] - m[(src + 5 * 256 + k) / 2]) <= 32, `${k}`);
});

// ---- read and written in one pass
test('a target sampled in its own pass: each draw reads what was drawn before it', async () => {
  const t = H.id(), m = await pipe('more');
  await run(tex(t)); await run(begin(t), [21, m], [24, 1, 0, t], DRAW, DRAW, DRAW, END);
  clean(); all(await pixels(t), 0.75);
});
test('through a sampler, with scissor and viewport kept over the split', async () => {
  const [t, s] = [H.id(), H.id()];
  await run(tex(t), [8, s, 0, 0, 0, 0, 0, 0, 1, 0, u64(0), u64(0x447a0000), 1]);
  await run(begin(t), [21, await pipe('smp')], [24, 1, 0, t], [25, 1, 0, s], [27, 0, 0, 8, 16], DRAW, DRAW, END);
  clean(); const px = await pixels(t);
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) assert.ok(Math.abs(px(x, y) - (x < 8 ? 0.25 : 0)) < 1e-5, `${x},${y}: ${px(x, y)}`);
});
test('another mip level of the target is no conflict; mipmaps are made', async () => {
  const [t, l] = [H.id(), H.id()], c = H.alloc(256);
  await run(tex(t, 16, 16, 125, 5, [0, 0], 4), [1, l, 256, c]); await fillTex(t, 0.5);
  const splits = (H.g.stats as any).hazardSplits, r = await pipe('lvl');
  await run(begin(t, 2, [0, 0, 0, 0], 1), [21, r], [22, 1, 0, l, 0], [24, 1, 0, t], DRAW, END);
  // (the argument covers all levels, the target among them: WebGPU forbids it, so it is copied)
  clean(); all(await pixels(t, 8, 8, 1), 0.5, 8, 8); assert.ok((H.g.stats as any).hazardSplits >= splits);
  const v = H.id(); await run([5, v, t, 125, 2, 0, 1, 0, 1]);
  const before = (H.g.stats as any).hazardSplits;
  await run(begin(t, 2, [0, 0, 0, 0], 2), [21, await pipe('rd')], [24, 1, 0, v], DRAW, END);
  clean(); all(await pixels(t, 4, 4, 2), 0.5, 4, 4); assert.equal((H.g.stats as any).hazardSplits, before);   // a view of level 0 alone: no copy
  await fillTex(t, 1); await run([55, t]); clean(); for (const [k, n] of [[1, 8], [2, 4], [3, 2]]) all(await pixels(t, n, n, k), 1, n, n);
});
test('written by one draw of a pass, read by the next: the pass is split', async () => {
  const [t, b] = [H.id(), H.id()], at = H.alloc(1024);
  await run(tex(t), [1, b, 1024, at]);
  await run(begin(t), [21, await pipe('count')], [22, 1, 0, b, 0], DRAW, [21, await pipe('seen')], [22, 1, 0, b, 0], DRAW, END);
  clean(); all(await pixels(t), 7);
});
test('read and written by one dispatch: a buffer, a texture', async () => {
  const [b, t] = [H.id(), H.id()], at = H.alloc(1024);
  for (let i = 0; i < 256; i++) H.dv.setUint32(at + i * 4, i, true);
  await run([1, b, 1024, at]);
  await run([40], [41, await kernel('inc')], [22, 2, 0, b, 0], [22, 2, 1, b, 0], [42, 256, 1, 1, 64, 1, 1], [42, 256, 1, 1, 64, 1, 1], [44]);
  clean(); for (let i = 0; i < 256; i++) assert.equal(H.dv.getUint32(at + i * 4, true), i + 2);
  await run(tex(t, 16, 16, 125, 7)); await fillTex(t, 0.5);
  await run([40], [41, await kernel('tinc')], [24, 2, 0, t], [24, 2, 1, t], [42, 16, 16, 1, 8, 8, 1], [44]);
  clean(); all(await pixels(t), 0.75);
});

// ---- memory shared by several resources
test('a linear texture and its buffer in one batch: what one writes the other reads', async () => {
  const [b, t, o, c] = [H.id(), H.id(), H.id(), H.id()], at = H.alloc(256 * 16), k = H.alloc(256);
  H.dv.setUint32(k, 0, true);
  await run([1, b, 4096, at], [1, c, 256, k], tex(t, 16, 16, 55, 5, [at, 256]), tex(o));
  H.dv.setUint32(k, 0x3f000000, true);                                      // 0.5 and a few ulps more
  await run([40], [41, await kernel('fill')], [22, 2, 0, b, 0], [22, 2, 1, c, 0], [42, 1024, 1, 1, 64, 1, 1], [44], begin(o), [21, await pipe('rd')], [24, 1, 0, t], DRAW, END);
  clean(); let px = await pixels(o); assert.ok(Math.abs(px(15, 15) - 0.5) < 1e-3, `${px(15, 15)}`);
  // the other way: drawn into through the texture, read through the buffer
  const d = H.id(), at2 = H.alloc(4096); await run([1, d, 4096, at2]);
  await run([20, 1, t, 0, 0, 2, 1, f64(1), f64(0), f64(0), f64(0), 0, 0, 0, f64(1)], END, [40], [41, await kernel('inc')], [22, 2, 0, d, 0], [22, 2, 1, b, 0], [42, 16, 1, 1, 16, 1, 1], [44]);
  clean(); assert.equal(H.dv.getUint32(at2, true), 0x3f800001);
});
test('two buffers over the same memory', async () => {
  const [a, b, c] = [H.id(), H.id(), H.id()], at = H.alloc(1024), o = H.alloc(1024), k = H.alloc(256); H.dv.setUint32(k, 5, true);
  await run([1, a, 1024, at], [1, b, 1024, at], [1, c, 1024, o], [1, 5000, 256, k]);
  await run([40], [41, await kernel('fill')], [22, 2, 0, a, 0], [22, 2, 1, 5000, 0], [42, 256, 1, 1, 64, 1, 1], [41, await kernel('inc')], [22, 2, 0, c, 0], [22, 2, 1, b, 0], [42, 256, 1, 1, 64, 1, 1], [44]);
  clean(); for (let i = 0; i < 256; i++) assert.equal(H.dv.getUint32(o + i * 4, true), 6 + i);
});
test('order: a blit into a texture after a draw that samples it; a blit out, then the buffer read', async () => {
  const [t, o, b, c] = [H.id(), H.id(), H.id(), H.id()], src = H.alloc(4096), dst = H.alloc(4096), o2 = H.alloc(4096);
  new Float32Array(H.mem, src, 1024).fill(0.875);
  await run(tex(t), tex(o), [1, b, 4096, src], [1, c, 4096, dst], [1, 5001, 4096, o2]); await fillTex(t, 0.5);
  await run(begin(o), [21, await pipe('rd')], [24, 1, 0, t], DRAW, END, [52, b, 0, 256, 0, 16, 16, 1, t, 0, 0, 0, 0, 0], [53, t, 0, 0, 0, 0, 0, 16, 16, 1, c, 0, 256, 0],
    [40], [41, await kernel('inc')], [22, 2, 0, 5001, 0], [22, 2, 1, c, 0], [42, 64, 1, 1, 64, 1, 1], [44]);
  clean(); all(await pixels(o), 0.5); all(await pixels(t), 0.875);
  assert.equal(H.dv.getUint32(o2, true), 0x3f600001);                       // 0.875's bits and one
});
test('buffer copies: within one buffer, and not of whole words', async () => {
  const b = H.id(), c = H.id(), at = H.alloc(256), to = H.alloc(256);
  for (let i = 0; i < 256; i++) H.u8[at + i] = i;
  await run([1, b, 256, at], [1, c, 256, to]);
  await run([51, b, 0, b, 8, 64], [51, b, 9, c, 3, 7]);
  clean(); assert.deepEqual([...H.u8.subarray(at + 8, at + 72)], Array.from({ length: 64 }, (_, i) => i)); assert.deepEqual([...H.u8.subarray(to + 3, to + 10)], [1, 2, 3, 4, 5, 6, 7]);
});

// ---- empty slots and shapes
test('unbound texture, sampler, buffer: zeros, counted', async () => {
  const o = H.id(), b0 = (H.g.stats as any).unbound;
  await run(tex(o));
  await run(begin(o), [21, await pipe('smp')], DRAW, END); all(await pixels(o), 0.125);
  await run(begin(o), [21, await pipe('buf')], DRAW, END); all(await pixels(o), 0.5);
  assert.ok((H.g.stats as any).unbound >= b0 + 3, `${(H.g.stats as any).unbound}`); clean();   // (counted by name in the report, not as drops: Metal reads zero too)
});
test('cube and array textures are bound as the shader declares them', async () => {
  const [c, a, o, s] = [H.id(), H.id(), H.id(), H.id()];
  await run(tex(c, 16, 16, 125, 5, [0, 0], 1, 1, 5), tex(a, 16, 16, 125, 5, [0, 0], 1, 4, 3), tex(o), [8, s, 0, 0, 0, 0, 0, 0, 1, 0, u64(0), u64(0x447a0000), 1]);
  for (let f = 0; f < 6; f++) await run([20, 1, c, 0, f, 2, 1, f64(f), f64(0), f64(0), f64(0), 0, 0, 0, f64(1)], END);
  for (let f = 0; f < 4; f++) await run([20, 1, a, 0, f, 2, 1, f64(f + 10), f64(0), f64(0), f64(0), 0, 0, 0, f64(1)], END);
  await run(begin(o), [21, await pipe('cube')], [24, 1, 0, c], [25, 1, 0, s], DRAW, END); all(await pixels(o), 1);      // -x
  await run(begin(o), [21, await pipe('arr')], [24, 1, 0, a], DRAW, END); all(await pixels(o), 12); clean();
  await run(begin(o), [21, await pipe('crd')], [24, 1, 0, c], DRAW, END); all(await pixels(o), 4); clean();             // +z
  const [l, v] = [H.id(), H.id()], row = H.alloc(256), box = H.alloc(256 * 4 * 4);
  for (let x = 0; x < 16; x++) H.dv.setFloat32(row + x * 16, x, true);
  for (let z = 0; z < 4; z++) H.dv.setFloat32(box + z * 1024, z + 20, true);
  await run(tex(l, 16, 1, 125, 1, [0, 0], 1, 1, 0), [6, l, 0, 0, 0, 16, 1, 1, 0, 0, 256, 0, row], [3, v, 7, 125, 4, 4, 4, 1, 1, 1, 1, 0, 0], [6, v, 0, 0, 0, 4, 4, 4, 0, 0, 256, 1024, box]);
  await run(begin(o), [21, await pipe('one')], [24, 1, 0, l], DRAW, END); const px = await pixels(o); for (let x = 0; x < 16; x++) assert.equal(px(x, 3), x);
  await run(begin(o), [21, await pipe('vol')], [24, 1, 0, v], DRAW, END); all(await pixels(o), 22); clean();
});
test('a texture of another shape than the shader reads: zeros, counted', async () => {
  const [t, o] = [H.id(), H.id()], b0 = count('binding');
  await run(tex(t), tex(o)); await run(begin(o), [21, await pipe('cube')], [24, 1, 0, t], DRAW, END);
  all(await pixels(o), 0); assert.ok(count('binding') + count('shader') > b0); P.problems();
});

// ---- the account
test('drops by process and kind, the first of each saved with its batch', () => {
  const d = H.g.drops();
  assert.ok(d.byProcess['7 Test (uid 0)'].format.count >= 2 && d.byProcess['8 Other (uid 0)'].lifetime.count === 1, JSON.stringify(d));
  const kinds = saved.map(([n]) => n); assert.equal(new Set(kinds).size, kinds.length);
  const f = saved.find(([n]) => n === '7-Test-uid-0--format')[1];
  assert.equal(f.kind, 'format'); assert.match(f.message, /GBGR422/); assert.ok(atob(f.batch).length > 40 && f.objects.some((o) => o.what === 'vs'));
  assert.match(H.g.report(), /drops: .*lifetime \d+/);
});
test('indexed strips: 16 and 32 bit indices, a restart, then the same pipeline without indices', async () => {
  const H = await host(), P = H.process(), { run } = P, out = H.alloc(4096), i16 = H.alloc(64), i32 = H.alloc(64);
  [0, 1, 2, 0xffff, 0, 1, 2].forEach((x, i) => { H.dv.setUint16(i16 + i * 2, x, true); H.dv.setUint32(i32 + i * 4, x === 0xffff ? 0xffffffff : x, true); });
  await run([9, 1, H.put(lib), lib.length, H.alloc(65536), 65536], [10, 2, 1, str('vs'), 0], [10, 3, 1, str('solid'), 0], P.pipeline(4, 2, 3, 115, [115, 1, 0, 0, 1, 1, 1, 1, 15]), [1, 20, 64, i16], [1, 21, 64, i32], [3, 5, 2, 115, 16, 16, 1, 1, 1, 1, 5, 0, 0]);
  for (const prim of [4, 2]) {
    await run(P.begin(5), [21, 4], [29, prim, 3, 0, 20, 0, 1, 0, 0], [29, prim, 3, 1, 21, 0, 1, 0, 0], [29, prim, 7, 0, 20, 0, 1, 0, 0], [28, prim, 0, 3, 1, 0], [30], [7, 5, 0, 0, 0, 16, 16, 1, 0, 0, 128, 0, out]);
    assert.deepEqual(P.problems(), []);
    if (prim === 4) assert.equal(H.dv.getUint16(out, true), 0x4100);   // 2.5: five triangles, a half each
  }
  assert.deepEqual(H.drops(), {});
});
done(test);
