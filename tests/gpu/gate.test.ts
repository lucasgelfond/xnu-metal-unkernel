// The pixel gate: what each class of app shader draws here against what the Mac's own Metal draws (gate.metal, gate-native.m):
// linked visible functions, stencil fills, pointers in memory, native write rounding, unused attributes, cast views.
//   node --test tests/gpu/gate.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { host, metallib, root, str, u64, f64, done } from './harness.ts';

const metal = path.join(root, 'tests/gpu/gate.metal'), lib = metallib(metal), d = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'));
test.after(() => fs.rmSync(d, { recursive: true, force: true }));
execFileSync('clang', ['-fobjc-arc', '-O1', '-w', '-framework', 'Foundation', '-framework', 'Metal', '-o', path.join(d, 'n'), path.join(root, 'tests/gpu/gate-native.m')], { stdio: ['ignore', 'pipe', 'pipe'] });
fs.mkdirSync(path.join(d, 'ref')); execFileSync(path.join(d, 'n'), [metal, path.join(d, 'ref')], { stdio: ['ignore', 'pipe', 'pipe'] });
const ref = (n) => fs.readFileSync(path.join(d, 'ref', n));
const f32 = (a) => Buffer.from(new Float32Array(a).buffer);
async function setup(env = {}) {
  const H = await host({ env }), P = H.process(), { run } = P, texels = new Float32Array(64).map((_, i) => (i * 37 % 64) / 64), k = H.put(f32([0.125, 0.5, 0.75, 1])), t = H.put(Buffer.from(texels.buffer));
  let id = 200; const ids = new Map(); const extra = [];
  // a function, under a name it is linked as, with function constant 0 a bool
  const fn = (name, as = '', flip = -1) => { const key = `${name} ${as} ${flip}`; if (!ids.has(key)) { ids.set(key, ++id); extra.push([10, id, 1, str(name), ...(flip < 0 ? [0] : [1, 0, 53, str(''), str(Buffer.from([flip]))]), str(as)]); } return ids.get(key); };
  const make = async (...cmds) => { const x = extra.splice(0); await run(...x, ...cmds); };
  await run([9, 1, H.put(lib), lib.length, H.alloc(65536), 65536], [1, 20, 16, k], [3, 30, 2, 55, 4, 4, 1, 1, 1, 1, 1, 0, 0], [6, 30, 0, 0, 0, 4, 4, 1, 0, 0, 16, 0, t], [3, 31, 2, 125, 4, 4, 1, 1, 1, 1, 1, 0, 0], [6, 31, 0, 0, 0, 4, 4, 1, 0, 0, 64, 0, t],
    [8, 40, 0, 0, 0, 0, 0, 0, 1, 0, u64(0), u64(0x447a0000), 1]);
  // pipeline with formats, write mask, stencil format, linked functions [[stage, id]]
  const pso = (pid, vs, fs_, fmt, { mask = 15, stencil = 0, linked = [] } = {}) => [12, pid, vs, fs_, 1, fmt, 0, 0, 0, 1, 0, 1, 0, mask, ...Array(7).fill([0, 0, 0, 0, 1, 0, 1, 0, 15]).flat(), 0, stencil, 1, 0, 0, linked.length, ...linked.flat()];
  return { ...H, P, run, fn, make, pso, read: async (tex, w, h, bpp) => { const at = H.alloc(w * h * bpp); await run([7, tex, 0, 0, 0, w, h, 1, 0, 0, w * bpp, 0, at]); return Buffer.from(H.u8.slice(at, at + w * h * bpp)); } };
}
const begin = (t, clear = [0, 0, 0, 0], stencil = 0, cs = 0) => [20, 1, t, 0, 0, 2, 1, ...clear.map(f64), 0, 0, 0, f64(1), stencil, 2, 1, cs];
// equal, as numbers of a type; float results of arithmetic may differ by rel
function same(what, have, want, type, rel = 0) {
  const H = new type(have.buffer, have.byteOffset, have.length / type.BYTES_PER_ELEMENT), W = new type(Uint8Array.from(want).buffer); assert.equal(H.length, W.length, what);
  let n = 0, first = ''; for (let i = 0; i < W.length; i++) if (!(H[i] === W[i] || Math.abs(H[i] - W[i]) <= rel * Math.max(1, Math.abs(W[i])) || (Number.isNaN(H[i]) && Number.isNaN(W[i])))) { if (!n++) first = `at ${i}: Metal ${W[i]}, host ${H[i]}`; }
  assert.equal(n, 0, `${what}: ${n} of ${W.length} differ, ${first}`);
}
test('linked visible functions: one, with function constants, calling another, in a kernel', async () => {
  const S = await setup(), { fn, make, pso, P, run } = S;
  const cases: [string, number[][]][] = [['gradient', [[2, fn('gradient', 'custom_fn')]]], ['checks0', [[2, fn('checks', 'custom_fn', 0)]]], ['checks1', [[2, fn('checks', 'custom_fn', 1)]]], ['nested', [[2, fn('nested', 'custom_fn')], [2, fn('doubled', 'twice_of')]]]];
  for (const [i, [name, linked]] of cases.entries()) {
    const v = fn('vs'), l = fn('linkf'); await make(pso(50 + i, v, l, 115, { linked }), [3, 60 + i, 2, 115, 16, 16, 1, 1, 1, 1, 5, 0, 0]);
    await run(begin(60 + i), [21, 50 + i], [22, 1, 0, 20, 0], [24, 1, 0, 30], [28, 3, 0, 3, 1, 0], [30]);
    assert.deepEqual(P.problems(), [], name); same(name, await S.read(60 + i, 16, 16, 8), ref(`link-${name}`), Uint16Array);
  }
  const at = S.alloc(64); const f = fn('linkk'), g = fn('doubled', 'twice_of');
  await make([11, 70, f, 1, 3, g], [1, 71, 64, at]);
  await run([40], [41, 70], [22, 2, 0, 71, 0], [42, 16, 1, 1, 4, 1, 1], [44]);
  assert.deepEqual(P.problems(), []); same('kernel', Buffer.from(S.u8.slice(at, at + 64)), ref('link-kernel'), Float32Array);
  assert.deepEqual(S.drops(), {});
});
test('a function that is not linked in is still a loud drop', async () => {
  const S = await setup(), { fn, make, pso, P, run } = S;
  const v = fn('vs'), l = fn('linkf'); await make(pso(50, v, l, 115), [3, 60, 2, 115, 16, 16, 1, 1, 1, 1, 5, 0, 0]);
  await run(begin(60), [21, 50], [22, 1, 0, 20, 0], [24, 1, 0, 30], [28, 3, 0, 3, 1, 0], [30]);
  assert.match(P.problems().join(), /foreign-callee/); assert.equal(S.drops().shader, 1);
});
test('fills by stencil: even-odd, nonzero by face, a reference, masks; a pass whose first pipeline has no fragment function', async () => {
  const S = await setup(), { fn, make, pso, P, run } = S, rot = S.put(f32([0.3, 0, 0, 0])), c1 = S.put(f32([0, 0.5, 1, 1])), c2 = S.put(f32([1, 0.5, 1, 1]));
  const KEEP = 0, ZERO = 1, REPLACE = 2, INCC = 3, INV = 5, INCW = 6, DECW = 7, ALWAYS = 7, NOTEQ = 5, LESS = 1;
  const vs = fn('vs'), star = fn('star'), solid = fn('solid');
  await make([1, 21, 16, rot], [1, 22, 16, c1], [1, 23, 16, c2], pso(50, star, 0, 80, { mask: 0, stencil: 253 }), pso(51, vs, solid, 80, { stencil: 253 }));
  for (let mode = 0; mode < 4; mode++) {
    const f = mode === 0 ? INV : mode === 3 ? REPLACE : INCW, b = mode === 0 ? INV : mode === 3 ? REPLACE : mode === 1 ? DECW : INCC, wm = mode === 3 ? 0x0f : 0xff, cmp = mode === 2 ? LESS : NOTEQ, rm = mode === 0 ? 1 : mode === 3 ? 0x0f : 0xff, o = 80 + mode * 4;
    await run([3, o, 2, 80, 64, 64, 1, 1, 1, 1, 5, 0, 0], [3, o + 1, 2, 253, 64, 64, 1, 1, 1, 1, 4, 0, 0], [13, o + 2, ALWAYS, 0, 1, ALWAYS, KEEP, KEEP, f, 0xff, wm, 1, ALWAYS, KEEP, KEEP, b, 0xff, wm], [13, o + 3, ALWAYS, 0, ...[0, 1].flatMap(() => [1, cmp, KEEP, KEEP, ZERO, rm, 0xff])]);
    await run(begin(o, [0.25, 0, 0, 1], o + 1, mode === 3 ? 0x50 : 0), [21, 50], [33, o + 2], [35, ...(mode === 3 ? [0xa5, 0xa5] : [0, 0])], [22, 0, 0, 21, 0], [28, 3, 0, 15, 1, 0],
      [21, 51], [33, o + 3], [35, ...(mode === 2 ? [1, 1] : [0, 0])], [22, 1, 0, 22, 0], [28, 3, 0, 3, 1, 0], [22, 1, 0, 23, 0], [27, 8, 8, 24, 24], [28, 3, 0, 3, 1, 0], [30]);
    assert.deepEqual(P.problems(), [], `mode ${mode}`); same(`mode ${mode}`, await S.read(o, 64, 64, 4), ref(`stencil-${mode}`), Uint8Array, 1);
  }
  assert.deepEqual(S.drops(), {});
});
test('pointers in memory and in aggregates; native rounding; attributes nothing reads', async () => {
  const S = await setup(), { fn, make, P, run } = S;
  for (const [i, n] of ['holder', 'pairs', 'rounds'].entries()) {
    const half = n === 'rounds', f = fn(n); await make([11, 50 + i, f], [3, 60 + i, 2, half ? 115 : 125, 16, 16, 1, 1, 1, 1, 2, 0, 0]);
    await run([40], [41, 50 + i], [24, 2, 0, 60 + i], [24, 2, 1, 31], [25, 2, 0, 40], [42, 16, 16, 1, 8, 8, 1], [44]);
    assert.deepEqual(P.problems(), [], n); same(n, await S.read(60 + i, 16, 16, half ? 8 : 16), ref(n), half ? Uint16Array : Float32Array, half ? 0 : 1e-6);
  }
  const at = S.alloc(64), f = fn('unusedSimd'); await make([11, 70, f], [1, 71, 64, at]);
  await run([40], [41, 70], [22, 2, 0, 71, 0], [42, 16, 1, 1, 4, 1, 1], [44]);
  assert.deepEqual(P.problems(), []); same('unusedSimd', Buffer.from(S.u8.slice(at, at + 64)), ref('unusedSimd'), Uint32Array);
});
test('cast views: another format\'s bits, read and written, in one pass and the next, and through a level', async () => {
  for (const env of [{}, { XNU_GPU_WITHOUT: 'texture-formats-tier1,texture-formats-tier2' }]) {
    const S = await setup(env), { fn, make, pso, P, run } = S, w = new Uint32Array(256).map((_, i) => 0x38003400 + i * 0x00410101), src = S.put(Buffer.from(w.buffer)), v = fn('vs'), bits = fn('bits'), set = fn('setBits');
    await make(pso(50, v, bits, 53), [11, 51, set]);
    for (const [i, fmt] of [65, 70, 80].entries()) {
      const a = 60 + i * 4; if (fmt === 80 && !S.g.device.features.has('bgra8unorm-storage')) continue;
      await run([3, a, 2, fmt, 16, 16, 1, 1, 1, 1, 7, 0, 0], [6, a, 0, 0, 0, 16, 16, 1, 0, 0, 64, 0, src], [5, a + 1, a, 53, 2, 0, 1, 0, 1], [3, a + 2, 2, 53, 16, 16, 1, 1, 1, 1, 5, 0, 0]);
      await run(begin(a + 2), [21, 50], [24, 1, 0, a + 1], [28, 3, 0, 3, 1, 0], [30], [40], [41, 51], [24, 2, 0, a + 1], [42, 16, 16, 1, 8, 8, 1], [44]);
      assert.deepEqual(P.problems(), [], `${fmt}`); same(`read ${fmt}`, await S.read(a + 2, 16, 16, 4), ref(`cast-read-${fmt}`), Uint32Array); same(`write ${fmt}`, await S.read(a, 16, 16, 4), ref(`cast-write-${fmt}`), Uint32Array);
      // the texture written again, the view read again
      await run([6, a, 0, 0, 0, 16, 16, 1, 0, 0, 64, 0, src], begin(a + 2), [21, 50], [24, 1, 0, a + 1], [28, 3, 0, 3, 1, 0], [30]);
      assert.deepEqual(P.problems(), []); same(`again ${fmt}`, await S.read(a + 2, 16, 16, 4), ref(`cast-read-${fmt}`), Uint32Array);
    }
    assert.deepEqual(S.drops(), {}); const n = (S.g.stats as any).castCopies; assert.ok(n >= 6 && n <= 12, `${n} copies`);
  }
});
done(test);
