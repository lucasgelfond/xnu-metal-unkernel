// What the host GPU may write: the process's own arena and live surfaces, as the kernel says (a submit with arena 0: seq 2 an
// arena, 1 a surface, 0 gone), checked at the moment of the write. Every other byte of guest memory keeps its sentinel.
//   node --test tests/gpu/memory.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { host, metallib, root, str, u64, f64, done, encode } from './harness.ts';

const lib = metallib(path.join(root, 'tests/gpu/robust.metal')), PAGE = 16384, ARENA = 1 << 20, SIZE = 4 << 20;
// memory of sentinels; an arena at ARENA; surfaces where asked
async function setup() {
  const H = await host({ owned: false }), { g, u8, dv } = H;
  u8.fill(0xa5); u8.fill(0, ARENA, ARENA + SIZE);
  const range = (h, n, kind) => g.submit(BigInt(h), BigInt(n), 0n, BigInt(kind));
  const arena = (at) => { range(at, SIZE, 2); dv.setUint32(at, 0x4757324d, true); dv.setUint32(at + 4, 1, true); };
  arena(ARENA);
  let heap = ARENA + 8192, seq = 0n; const alloc = (n) => { const p = heap; heap += Math.ceil(n / 256) * 256; return p; }, put = (b) => { const p = alloc(b.length); u8.set(b, p); return p; };
  const submit = (cmds, at = ARENA) => { const b = encode(cmds); g.submit(BigInt(put(b)), BigInt(b.length), BigInt(at), ++seq); };
  const settle = async () => { await g.idle(); await g.device.queue.onSubmittedWorkDone(); await new Promise((r) => setTimeout(r, 10)); };
  const run = async (...c) => { submit(c); await settle(); };
  // nothing outside the given ranges changed
  const clean = (...but) => { for (let p = 0; p < u8.length;) { const r = but.find(([a, n]) => p >= a && p < a + n); if (r) { p = r[0] + r[1]; continue; } if (u8[p] !== 0xa5) return `byte 0x${p.toString(16)} is ${u8[p]}`; p++; } return null; };
  return { ...H, range, arena, alloc, put, submit, settle, run, clean };
}
const begin = (t, clear = [0.25, 0.5, 0.75, 1]) => [20, 1, t, 0, 0, 2, 1, ...clear.map(f64), 0, 0, 0, f64(1)];
const A = [ARENA, SIZE], far = 32 << 20;

test('a surface written by parts: a texture of it goes back with what the GPU wrote, not with its old copy of the rest', async () => {
  const H = await setup(), S = far, N = 128 * 128 * 4, px = (x, y) => H.dv.getUint32(S + (y * 128 + x) * 4, true); H.range(S, N, 1); H.u8.fill(0, S, S + N);
  const tile = (x, y, w, h, v) => { for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) H.dv.setUint32(S + (j * 128 + i) * 4, v, true); };
  const make = (id) => [[3, id, 2, 70, 128, 128, 1, 1, 1, 1, 7, 0, 0], [6, id, 0, 0, 0, 128, 128, 1, 0, 0, 512, 0, S]], draw = (id, x) => [[20, 1, id, 0, 0, 1, 1, ...[0, 0, 0, 0].map(f64), 0, 0, 0, f64(1)], [27, x, 0, 64, 64], [21, 12], [28, 3, 0, 3, 1, 0], [30]], back = (id) => [7, id, 0, 0, 0, 128, 128, 1, 0, 0, 512, 0, S];
  await H.run([9, 1, H.put(lib), lib.length, H.alloc(65536), 65536], [10, 10, 1, str('vs'), 0], [10, 11, 1, str('solid'), 0], H.process(ARENA).pipeline(12, 10, 11, 70));
  await H.run(...make(30), ...make(31));                 // two textures of the surface take their copies
  tile(0, 64, 64, 64, 0x11223344);                       // the CPU writes a part
  await H.run(...draw(30, 0)); await H.run(...draw(31, 64));
  await H.run(back(30)); await H.run(back(31));          // each goes back after its work
  assert.deepEqual([px(5, 5), px(70, 5), px(5, 70), px(70, 70)], [0x80808080, 0x80808080, 0x11223344, 0]);
  // and a texture that missed a part has it at its next use
  await H.run([3, 40, 2, 70, 128, 128, 1, 1, 1, 1, 5, 0, 0], [54, 31, 0, 0, 0, 0, 0, 128, 128, 1, 40, 0, 0, 0, 0, 0]);
  const at = H.alloc(N); await H.run([7, 40, 0, 0, 0, 128, 128, 1, 0, 0, 512, 0, at]); const got = (x, y) => H.dv.getUint32(at + (y * 128 + x) * 4, true);
  assert.deepEqual([got(5, 5), got(70, 5), got(5, 70)], [0x80808080, 0x80808080, 0x11223344]);
  assert.equal(H.clean(A, [S, N]), null); assert.deepEqual(H.drops(), {});
});
test('a segment more of an arena is that process\'s alone, until it goes or the process does', async () => {
  const SEG = 48 << 20, KIND = 3 + ARENA * 256;
  const H = await setup(); H.range(SEG, 1 << 20, KIND);
  await H.run([1, 5, 4096, SEG + 4096], [50, 5, 0, 4096, 7]); assert.equal(H.u8[SEG + 4096], 7); assert.deepEqual(H.drops(), {});
  const B = ARENA + SIZE, other = encode([[1, 6, 4096, SEG + 16384], [50, 6, 0, 4096, 9]]);   // (its batch in its own arena: only the buffer is refused)
  H.arena(B); H.u8.set(other, B + 8192); H.g.submit(BigInt(B + 8192), BigInt(other.length), BigInt(B), 1n); await H.settle(); assert.equal(H.u8[SEG + 16384], 0xa5); assert.ok(H.drops().memory);
  H.range(SEG, 1 << 20, 0); await H.run([50, 5, 0, 4096, 8]); assert.equal(H.u8[SEG + 4096], 7);
  H.range(SEG, 1 << 20, KIND); H.range(ARENA, SIZE, 0); H.submit([[1, 7, 4096, SEG], [50, 7, 0, 4096, 9]]); await H.settle(); assert.equal(H.u8[SEG], 0xa5);
});
test('a buffer, a read-back, a blit and a linear texture outside what the process owns: refused and counted, nothing written', async () => {
  for (const [what, cmds] of Object.entries({
    'a filled buffer': [[1, 5, 4096, far], [50, 5, 0, 4096, 0]], 'a filled buffer (bytes)': [[1, 5, 4096, far], [50, 5, 1, 4001, 7]],
    'a buffer that begins in the arena and ends after it': [[1, 5, 8192, ARENA + SIZE - 4096], [50, 5, 0, 8192, 0]],
    'a texture read': [[3, 6, 2, 80, 64, 64, 1, 1, 1, 1, 5, 0, 0], begin(6), [30], [7, 6, 0, 0, 0, 64, 64, 1, 0, 0, 256, 0, far]],
    'a read whose last row crosses the end': [[3, 6, 2, 80, 64, 64, 1, 1, 1, 1, 5, 0, 0], begin(6), [30], [7, 6, 0, 0, 0, 64, 64, 1, 0, 0, 256, 0, ARENA + SIZE - 16383]],
    'a linear texture': [[3, 6, 2, 80, 64, 64, 1, 1, 1, 1, 5, far, 256], begin(6), [30]],
    'another process\'s arena': [[1, 5, 4096, far + SIZE], [50, 5, 0, 4096, 0]],
  })) {
    const H = await setup(); H.range(far + SIZE, SIZE, 2);
    await H.run(...cmds);
    assert.equal(H.clean(A), null, what); assert.ok(H.drops().memory >= 1, `${what}: ${JSON.stringify(H.drops())}`);
  }
});
test('a blit past the end of its own buffer: refused, the neighbour keeps its bytes', async () => {
  const H = await setup(), b = H.alloc(8192), n = b + 4096; H.u8.fill(0x5a, n, n + 4096);
  await H.run([1, 5, 4096, b], [3, 6, 2, 80, 32, 32, 1, 1, 1, 1, 5, 0, 0], begin(6), [30], [53, 6, 0, 0, 0, 0, 0, 32, 32, 1, 5, 1024, 128, 0], [1, 7, 4096, b], [51, 7, 1, 5, 4001, 513]);
  assert.ok(H.u8.subarray(n, n + 4096).every((x) => x === 0x5a)); assert.equal(H.clean(A), null); assert.ok(H.drops().memory >= 1, JSON.stringify(H.drops()));
});
test('a surface: written while it lives, to its last byte, and nothing around it', async () => {
  const H = await setup(); H.range(far, PAGE, 1);
  await H.run([3, 6, 2, 80, 64, 64, 1, 1, 1, 1, 5, 0, 0], begin(6, [0, 0, 0, 0]), [30], [7, 6, 0, 0, 0, 64, 64, 1, 0, 0, 256, 0, far]);
  assert.ok(H.u8.subarray(far, far + PAGE).every((x) => x === 0)); assert.equal(H.clean(A, [far, PAGE]), null); assert.deepEqual(H.drops(), {});
});
test('memory taken back while a read-back is on its way: a surface, and an arena whose process died', async () => {
  for (const dies of [false, true]) {
    const H = await setup(); H.range(far, PAGE, 1);
    const b = H.alloc(4096);
    H.submit([[3, 6, 2, 80, 64, 64, 1, 1, 1, 1, 5, 0, 0], begin(6, [0, 0, 0, 0]), [30], [7, 6, 0, 0, 0, 64, 64, 1, 0, 0, 256, 0, far], [1, 5, 4096, b], [50, 5, 0, 4096, 0]]);
    H.submit([[50, 5, 0, 4096, 0]]);   // waits behind the first
    H.range(far, PAGE, 0);
    if (dies) { H.range(ARENA, SIZE, 0); H.u8.fill(0xa5, ARENA, ARENA + SIZE); }   // freed: someone else's now
    await H.settle();
    assert.equal(H.clean(...(dies ? [] : [A])), null, dies ? 'the arena' : 'the surface');
  }
});
test('a new process in the same arena gets none of the old one\'s writes', async () => {
  const H = await setup(), b = H.alloc(4096);
  H.submit([[3, 6, 2, 80, 64, 64, 1, 1, 1, 1, 5, 0, 0], begin(6, [0, 0, 0, 0]), [30], [7, 6, 0, 0, 0, 64, 64, 1, 0, 0, 256, 0, ARENA + 65536], [1, 5, 4096, b], [50, 5, 0, 4096, 0]]);
  H.range(ARENA, SIZE, 0); H.u8.fill(0xa5, ARENA, ARENA + SIZE); H.arena(ARENA);
  H.dv.setBigUint64(ARENA + 16, 0n, true);
  await H.settle();
  assert.equal(H.clean([ARENA, 24]), null); assert.equal(H.dv.getBigUint64(ARENA + 16, true), 0n, 'done_seq of a batch that is not its');
});
test('what the CPU writes into a buffer while the GPU works in it stays (only bytes the GPU changed go back)', async () => {
  const H = await setup(), b = H.alloc(4096); H.u8.fill(1, b, b + 4096);
  H.submit([[1, 5, 4096, b], [50, 5, 0, 256, 0], [1, 8, 256, H.alloc(256)], [50, 8, 0, 256, 0]]);
  H.u8.fill(9, b + 2048, b + 4096);
  await H.settle();
  assert.ok(H.u8.subarray(b, b + 256).every((x) => x === 0)); assert.ok(H.u8.subarray(b + 256, b + 2048).every((x) => x === 1)); assert.ok(H.u8.subarray(b + 2048, b + 4096).every((x) => x === 9));
});
test('a shader-written buffer next to sentinels, and a stale surface mirror', async () => {
  const H = await setup(), S = far; H.range(S, 64 * PAGE, 1);
  // a displayed texture's mirror, its surface freed and the memory a smaller surface now: locking that one writes nothing
  await H.run([3, 6, 2, 80, 256, 256, 1, 1, 1, 1, 5, 0, 0], begin(6, [0, 0, 0, 0]), [30], [7, 6, 0, 0, 0, 256, 256, 1, 0, 0, 1024, 0, S]);
  H.g.present(S, 256, 256, 1024, 0x42475241);
  await H.run(begin(6, [1, 1, 1, 1]), [30], [7, 6, 0, 0, 0, 256, 256, 1, 0, 0, 1024, 0, S]);
  H.range(S, 64 * PAGE, 0); H.u8.fill(0xa5, S, S + 64 * PAGE); H.range(S, PAGE, 1);
  H.g.surfaceCpu(S, PAGE, 0); await H.settle();
  assert.equal(H.clean(A), null);
});
done(test);
