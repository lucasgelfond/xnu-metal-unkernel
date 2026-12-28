// Argument buffers (arguments.metal) against the Mac's own Metal (arguments-native.m): the layouts of their encoders, the guest
// library's reading of them, and what shaders make of the handles in them.
//   node --test tests/gpu/arguments.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { host, metallib, root, str, u64, f64, done } from './harness.ts';

const metal = path.join(root, 'tests/gpu/arguments.metal'), lib = metallib(metal), d = fs.mkdtempSync(path.join(os.tmpdir(), 'arguments-')), native = path.join(d, 'n');
test.after(() => fs.rmSync(d, { recursive: true, force: true }));
execFileSync('clang', ['-fobjc-arc', '-O1', '-w', '-framework', 'Foundation', '-framework', 'Metal', '-o', native, path.join(root, 'tests/gpu/arguments-native.m')], { stdio: ['ignore', 'pipe', 'pipe'] });
fs.mkdirSync(path.join(d, 'ref')); execFileSync(native, [metal, path.join(d, 'ref')], { stdio: ['ignore', 'pipe', 'pipe'] });
const ref = (n) => fs.readFileSync(path.join(d, 'ref', n)), f32 = (a) => Buffer.from(new Float32Array(a).buffer);
const layouts = Object.fromEntries(ref('layouts').toString().trim().split('\n').map((l) => { const [n, size, align, ...at] = l.split(' '); return [n, { line: l.slice(n.length + 1), at: { 0: 0, ...Object.fromEntries(at.map((x) => x.split('@').map(Number))) }, size: Number(size) }]; }));
const floats = (b) => new Float32Array(Uint8Array.from(b).buffer);
const half = (h) => { const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023; return e ? s * (1 + m / 1024) * 2 ** (e - 15) : s * m * 2 ** -24; };
function close(what, have, want, tol = 1e-5) {
  assert.equal(have.length, want.length, what);
  let n = 0, first = ''; have.forEach((x, i) => { if (Math.abs(x - want[i]) > tol * Math.max(1, Math.abs(want[i]))) first ||= `${i}: ${x}, Metal ${want[i]} (${++n})`; });
  assert.equal(first, '', what);
}
async function setup() {
  const H = await host(), P = H.process(), { run } = P;
  const T = [], S = [40, 41], words = (n) => new BigUint64Array(H.mem, n, 32);
  let next = 500; const fns = new Map();
  await run([9, 1, H.put(lib), lib.length, H.alloc(65536), 65536]);
  for (let i = 0; i < 6; i++) { const t = 30 + i; T.push(t); await run([3, t, 2, 125, 4, 4, 1, 1, 1, 1, 1, 0, 0], [6, t, 0, 0, 0, 4, 4, 1, 0, 0, 64, 0, H.put(f32(Array.from({ length: 64 }, (_, k) => (k * 37 % 64) / 64 + i)))]); }
  await run([8, 40, 0, 0, 0, 0, 0, 0, 1, 0, u64(0), f64(0), 1], [8, 41, 1, 1, 0, 2, 2, 0, 1, 0, u64(0), f64(0), 1]);
  const buf = async (bytes) => { const id = next++, h = typeof bytes === 'number' ? H.alloc(bytes) : H.put(bytes), n = typeof bytes === 'number' ? bytes : bytes.length; await run([1, id, n, h]); return { id, h, n, out: () => Buffer.from(H.u8.slice(h, h + n)) }; };
  const fn = async (name) => { if (!fns.has(name)) { fns.set(name, next); await run([10, next++, 1, str(name), 0, str('')]); } return fns.get(name); };
  const pso = async (name) => { const id = next++; await run([11, id, await fn(name), 0]); return id; };
  // an argument buffer of a layout (the native encoder's offsets): {id: handle or bytes}
  const args = (l, o) => { const b = Buffer.alloc(l.size); for (const [k, v] of Object.entries(o)) if (Buffer.isBuffer(v)) v.copy(b, l.at[k]); else b.writeBigUInt64LE(BigInt(v as any), l.at[k]); return b; };
  return { ...H, run, P, T, S, buf, fn, pso, args, words, seeded: (n, seed) => buf(f32(Array.from({ length: n / 4 }, (_, i) => i / 8 + seed))) };
}
test('the layouts of argument encoders: the host\'s, read by the guest library, and descriptors\' are Metal\'s', async () => {
  const H = await setup(), at = H.alloc(65536);
  const got = {};
  for (const [n, index] of [['all', 0], ['buffers', 2], ['layout2', 2], ['layout3', 3], ['layout4', 4], ['layout5', 5]]) {
    await H.run([16, await H.fn(n), at, 65536]);
    fs.writeFileSync(path.join(d, 'words'), H.u8.slice(at, at + 65536));
    for (const l of execFileSync(native, ['-words', path.join(d, 'words')]).toString().trim().split('\n')) { const i = l.indexOf(' '), k = Number(l.slice(0, i)); got[k === index ? n : `${n}.in`] ??= l.slice(i + 1); }
  }
  for (const l of execFileSync(native, ['-descs']).toString().trim().split('\n')) got[l.split(' ')[0]] = l.slice(l.indexOf(' ') + 1);
  assert.deepEqual(got, Object.fromEntries(Object.entries(layouts).map(([k, v]) => [k, v.line])));
  // words that are not what they say
  fs.writeFileSync(path.join(d, 'words'), Buffer.from(new Uint32Array([1, 0, 8, 8, 0x10000000]).buffer)); assert.throws(() => execFileSync(native, ['-words', path.join(d, 'words')], { stdio: 'pipe' }));
  assert.deepEqual(H.drops(), {});
});
test('kernels: every kind of member, pointers, arrays by run-time index, per-thread structs, setBytes, writes', async () => {
  const H = await setup(), { T, S, run, args } = H;
  const C = await H.seeded(64, 3), O = await H.buf(1024), N = await H.buf(args(layouts['all.in'], { 0: T[5], 1: f32([0.25]) }));
  const A = await H.buf(args(layouts.all, { 0: T[0], 1: S[1], 2: C.h, 3: O.h, 4: f32([1, 2, 3, 4]), 5: T[1], 6: T[2], 7: T[3], 8: T[4], 9: N.h }));
  await run([40], [41, await H.pso('all')], [22, 2, 0, A.id, 0], [23, 2, 1, u64(4), Buffer.from(new Uint32Array([1, 0]).buffer)], [42, 8, 8, 1, 8, 8, 1], [44]);
  assert.deepEqual(H.P.problems(), []); close('all', floats(O.out()), floats(ref('all')));
  const one = Buffer.alloc(64); for (let i = 0; i < 4; i++) { one.writeBigUInt64LE(BigInt(T[i + 1]), i * 16); one.writeFloatLE(i + 1, i * 16 + 8); }
  const B = await H.buf(one), O2 = await H.buf(256);
  await run([40], [41, await H.pso('bindless')], [22, 2, 0, B.id, 0], [22, 2, 1, O2.id, 0], [42, 16, 1, 1, 16, 1, 1], [44]);
  assert.deepEqual(H.P.problems(), []); close('bindless', floats(O2.out()), floats(ref('bindless')));
  const two = Buffer.alloc(48); for (let i = 0; i < 4; i++) { two.writeBigUInt64LE(BigInt(T[i + 1]), (i >> 1) * 24 + (i & 1) * 8); two.writeFloatLE(i + 1, (i >> 1) * 24 + 16); }
  const B2 = await H.buf(two), O3 = await H.buf(256);
  await run([40], [41, await H.pso('bindless2')], [22, 2, 0, B2.id, 0], [22, 2, 1, O3.id, 0], [23, 2, 2, u64(4), Buffer.from(new Uint32Array([1, 0]).buffer)], [42, 16, 1, 1, 16, 1, 1], [44]);
  assert.deepEqual(H.P.problems(), []); close('bindless2', floats(O3.out()), floats(ref('bindless2')));
  const I = [], Q = [], m = {}; for (let i = 0; i < 3; i++) { I.push(await H.seeded(128, i)); m[i] = I[i].h + 16 * i; } for (let i = 0; i < 2; i++) { Q.push(await H.buf(64)); m[3 + i] = Q[i].h; m[5 + 3 * i] = f32([100 * i]); m[6 + 3 * i] = T[i]; m[7 + 3 * i] = S[0]; }
  const A2 = await H.buf(args(layouts.buffers, m));
  await run([40], [41, await H.pso('buffers')], [22, 2, 2, A2.id, 0], [42, 12, 1, 1, 12, 1, 1], [44]);
  assert.deepEqual(H.P.problems(), []); close('buffers', floats(Buffer.concat([Q[0].out(), Q[1].out()])), floats(ref('buffers')));
  const w = Buffer.alloc(24); for (let i = 0; i < 3; i++) { await run([3, 60 + i, 2, 125, 8, 8, 1, 1, 1, 1, 3, 0, 0]); w.writeBigUInt64LE(BigInt(60 + i), 8 * i); }
  await run([40], [41, await H.pso('writes')], [23, 2, 0, u64(24), w], [42, 8, 8, 3, 8, 8, 1], [44]);
  assert.deepEqual(H.P.problems(), []);
  for (let i = 0; i < 3; i++) { const at = H.alloc(1024); await run([7, 60 + i, 0, 0, 0, 8, 8, 1, 0, 0, 128, 0, at]); close(`writes ${i}`, floats(Buffer.from(H.u8.slice(at, at + 1024))), floats(ref(`writes${i}`))); }
  assert.deepEqual(H.drops(), {});
});
test('handles the GPU writes into an argument buffer, used by the next dispatch of the same encoder', async () => {
  const H = await setup(), { T, run } = H, one = Buffer.alloc(64); for (let i = 0; i < 4; i++) { one.writeBigUInt64LE(BigInt(T[i + 1]), i * 16); one.writeFloatLE(i + 1, i * 16 + 8); }
  const A = await H.buf(one), B = await H.buf(64), O = await H.buf(256);
  await run([40], [41, await H.pso('copies')], [22, 2, 0, A.id, 0], [22, 2, 1, B.id, 0], [42, 4, 1, 1, 4, 1, 1], [41, await H.pso('bindless')], [22, 2, 0, B.id, 0], [22, 2, 1, O.id, 0], [42, 16, 1, 1, 16, 1, 1], [44]);
  assert.deepEqual(H.P.problems(), []); close('copies', floats(O.out()), floats(ref('copies'))); assert.deepEqual(H.drops(), {});
});
test('draws: a vertex stage\'s buffer, a fragment stage\'s arrays, at an offset; a handle that is none is a loud zero', async () => {
  const H = await setup(), { T, S, run } = H, P = await H.buf(f32([-1, -1, 3, -1, -1, 3]));
  const va = Buffer.alloc(32); va.writeBigUInt64LE(BigInt(P.h)); va.writeFloatLE(0.25, 16); const VA = await H.buf(va);
  const fa = Buffer.alloc(256 + 40); [T[0], T[1], T[2], S[0], S[1]].forEach((x, i) => fa.writeBigUInt64LE(BigInt(x), 256 + 8 * i)); const FA = await H.buf(fa);
  const id = 90; await run([3, 80, 2, 115, 16, 16, 1, 1, 1, 1, 5, 0, 0], H.P.pipeline(id, await H.fn('vs'), await H.fn('fs'), 115));
  const cmds = [H.P.begin(80, 2, [0, 0, 0, 1]), [21, id], [22, 0, 0, VA.id, 0], [22, 1, 3, FA.id, 256]];
  for (let k = 0; k < 3; k++) cmds.push([27, k * 5, 0, 5, 16], [23, 1, 4, u64(4), Buffer.from(new Uint32Array([k, 0]).buffer)], [28, 3, 0, 3, 1, 0]);
  await run(...cmds, [30]);
  assert.deepEqual(H.P.problems(), []);
  const at = H.alloc(2048); await run([7, 80, 0, 0, 0, 16, 16, 1, 0, 0, 128, 0, at]);
  const px = (b) => [...new Uint16Array(Uint8Array.from(b).buffer)].map(half);
  close('draw', px(H.u8.slice(at, at + 2048)), px(ref('draw')), 2e-3); assert.deepEqual(H.drops(), {});
  H.dv.setBigUint64(P.h, 0n, true); H.dv.setBigUint64(VA.h, 0x7777n, true);
  await run(H.P.begin(80), [21, id], [22, 0, 0, VA.id, 0], [22, 1, 3, FA.id, 256], [28, 3, 0, 3, 1, 0], [30]);
  assert.deepEqual(H.drops(), { binding: 1 }); assert.match(JSON.stringify(H.g.drops().byProcess), /names no buffer, zeros instead/);
});
test('an address made of an integer, and more elements than there are slots, are loud drops', async () => {
  const H = await setup(), { T, run } = H, O = await H.buf(256), A = await H.buf(Buffer.concat([u64(O.h), u64(0)]));
  await run([40], [41, await H.pso('forged')], [22, 2, 0, A.id, 0], [22, 2, 1, O.id, 0], [42, 4, 1, 1, 4, 1, 1], [44]);
  assert.match(H.P.problems().join(), /unbounded-pointer-provenance/); assert.equal(H.drops().shader, 1);
  const many = Buffer.alloc(16 * 200); for (let i = 0; i < 200; i++) many.writeBigUInt64LE(BigInt(T[0]), i * 16);
  const B = await H.buf(many);
  await run([40], [41, await H.pso('bindless')], [22, 2, 0, B.id, 0], [22, 2, 1, O.id, 0], [42, 16, 1, 1, 16, 1, 1], [44]);
  assert.match(H.P.problems().join(), /more than 128 elements/); assert.equal(H.drops().binding, 1);
});
done(test);
