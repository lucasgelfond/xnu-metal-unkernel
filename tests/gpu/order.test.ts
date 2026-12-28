// A batch that waits for a pipeline the host still compiles: its process's later batches wait behind it, in order; other processes' go by.
//   node --test tests/gpu/order.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { host, metallib, root, str, f64, encode, done } from './harness.ts';

const lib = metallib(path.join(root, 'tests/gpu/robust.metal'));
async function setup() {
  const H = await host(), at = [1 << 20, 3 << 20], seq = [0n, 0n], held = [];
  for (const a of at) { H.dv.setUint32(a, 0x4757324d, true); H.dv.setUint32(a + 4, 1, true); }
  const send = (p, ...cmds) => { const b = encode(cmds); H.g.submit(BigInt(H.put(b)), BigInt(b.length), BigInt(at[p]), ++seq[p]); };
  const doneSeq = (p) => Number(H.dv.getBigUint64(at[p] + 16, true));
  // render pipelines take until they are let go
  const make = H.g.device.createRenderPipelineAsync.bind(H.g.device);
  const hold = () => { H.g.device.createRenderPipelineAsync = (d) => new Promise((ok, no) => held.push(() => make(d).then(ok, no))); };
  const letGo = (n = held.length) => { for (const f of held.splice(0, n)) f(); };
  const P = H.process(at[0]);
  for (const p of [0, 1]) send(p, [9, 1, H.put(lib), lib.length, H.alloc(65536), 65536], [10, 2, 1, str('vs'), 0], [10, 3, 1, str('solid'), 0], P.pipeline(7, 2, 3, 70), P.pipeline(8, 2, 3, 80), [3, 20, 2, 70, 64, 64, 1, 1, 1, 1, 5, 0, 0], [3, 21, 2, 80, 64, 64, 1, 1, 1, 1, 5, 0, 0]);
  await H.g.idle(); H.logs.length = 0;
  const tick = () => new Promise((r) => setTimeout(r, 30));
  return { ...H, send, doneSeq, hold, letGo, held, tick, at, said: () => H.logs.filter((x) => !/host GPU|arithmetic|process/.test(x)) };
}
const draw = (t, pso) => [[20, 1, t, 0, 0, 2, 1, ...[0, 0, 0, 0].map(f64), 0, 0, 0, f64(1)], [21, pso], [28, 3, 0, 3, 1, 0], [30]];
test('another process goes by; the process\'s own batches keep their order', async () => {
  const H = await setup(), X = H.alloc(16384), Y = H.alloc(4096); H.hold();
  H.send(0, [1, 30, 16384, X], ...draw(20, 7), [53, 20, 0, 0, 0, 0, 0, 64, 64, 1, 30, 0, 256, 16384]);   // a draw that waits, copied to X
  H.send(0, [50, 30, 0, 8, 0x77]);                                                                        // then X's first bytes filled
  H.send(0, ...draw(21, 8), [50, 30, 8, 8, 0x66]);                                                        // and another that waits
  H.send(1, [1, 31, 4096, Y], [50, 31, 0, 4096, 0x55]);
  await H.tick();
  assert.equal(H.doneSeq(1), 2); assert.equal(H.u8[Y + 100], 0x55); assert.equal(H.doneSeq(0), 1); assert.equal(H.u8[X], 0); assert.ok(H.g.busy());
  H.send(1, [50, 31, 0, 16, 0x44]); await H.tick(); assert.equal(H.doneSeq(1), 3);
  H.letGo(1); await H.tick(); await H.tick();
  assert.equal(H.doneSeq(0), 3); assert.deepEqual([H.u8[X], H.u8[X + 8], H.u8[X + 300]], [0x77, 0x80, 0x80]);   // the first two are done, the third waits
  H.letGo(); await H.g.idle();
  assert.equal(H.doneSeq(0), 4); assert.deepEqual([H.u8[X], H.u8[X + 8], H.u8[X + 16]], [0x77, 0x66, 0x80]);
  assert.deepEqual(H.said(), []); assert.deepEqual(H.drops(), {}); assert.equal((H.g.stats as any).asides, 2); assert.ok(!H.g.busy());
});
test('both wait, the second process\'s pipeline comes first', async () => {
  const H = await setup(), X = H.alloc(16384), Y = H.alloc(16384); H.hold();
  for (const [p, m] of [[0, X], [1, Y]]) H.send(p, [1, 30, 16384, m], ...draw(p ? 21 : 20, p ? 8 : 7), [53, p ? 21 : 20, 0, 0, 0, 0, 0, 64, 64, 1, 30, 0, 256, 16384]);
  await H.tick(); assert.equal(H.held.length, 2);
  H.held.splice(1, 1)[0](); await H.tick(); await H.tick();
  assert.equal(H.doneSeq(1), 2); assert.equal(H.u8[Y + 8], 0x80); assert.equal(H.doneSeq(0), 1);
  H.letGo(); await H.g.idle(); assert.equal(H.doneSeq(0), 2); assert.equal(H.u8[X + 8], 0x80); assert.deepEqual(H.said(), []);
});
test('a process that ends while it waits: nothing of it runs, the others go on', async () => {
  const H = await setup(), X = H.alloc(16384), Y = H.alloc(4096);
  for (const [a, n, kind] of [[8 << 20, 120 << 20, 1], [H.at[1], 1 << 20, 2], [H.at[0], 1 << 20, 2]]) H.g.submit(BigInt(a), BigInt(n), 0n, BigInt(kind));   // (in the place of all memory as the test's)
  H.hold();
  H.send(0, [1, 30, 16384, X], ...draw(20, 7), [53, 20, 0, 0, 0, 0, 0, 64, 64, 1, 30, 0, 256, 16384]); H.send(0, [50, 30, 0, 8, 0x77]);
  await H.tick(); H.g.submit(BigInt(H.at[0]), BigInt(1 << 20), 0n, 0n);
  H.letGo(); await H.g.idle();
  assert.equal(H.u8[X], 0); H.send(1, [1, 31, 4096, Y], [50, 31, 0, 4096, 0x55]); await H.g.idle(); assert.equal(H.u8[Y], 0x55);
});
test('an error of one is told as its own', async () => {
  const H = await setup(), Y = H.alloc(4096); H.hold();
  H.send(0, ...draw(20, 7)); H.send(1, [1, 31, 4096, Y], [3, 40, 2, 70, 8, 8, 1, 1, 1, 1, 5, 0, 0], [6, 40, 4, 4, 0, 8, 8, 1, 0, 0, 32, 0, Y]);   // a write past the texture's edge
  await H.tick(); H.letGo(); await H.g.idle(); await H.tick();
  const by = H.g.drops().byProcess; assert.deepEqual(Object.keys(by), [`arena 0x${H.at[1].toString(16)}`]); assert.equal(H.doneSeq(0), 2);
});
done(test);
