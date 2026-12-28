// host/smp/rpc.ts: CPU 0's host calls for the other CPUs, with Workers as the CPUs. node --test tests/smp/rpc.test.ts
// The kernel lock is what makes the callers one at a time; here a word of a fake xnu_smp_area plays it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker, isMainThread, workerData, parentPort } from 'node:worker_threads';
import { Rpc, RpcSet, rpcBuffer } from '../../host/smp/rpc.ts';

const NAMES = ['add', 'echo'];
const fakeArea = (sab) => ({ i32: new Int32Array(sab, 0, 64), raise(c, bits) { Atomics.or(this.i32, 16 + c, bits); Atomics.notify(this.i32, 16 + c); } });

if (!isMainThread) {
  const { rpc, area, cpu, n, locked, set } = workerData, A = fakeArea(area), r = set ? new RpcSet(rpc, NAMES, () => {}) : new Rpc(rpc, NAMES, () => {});
  let bad = 0, err = null;
  try {
    for (let i = 0; i < n; i++) {
      if (locked) while (Atomics.compareExchange(A.i32, 0, 0, 1 + cpu) !== 0);
      const v = r.call(A, 0, [cpu * 1000000 + i, 7n], cpu, !!set);
      if (v !== BigInt(cpu * 1000000 + i + 7)) bad++;
      if (locked) Atomics.store(A.i32, 0, 0);
    }
  } catch (e) { err = String(e.message); }
  parentPort.postMessage({ bad, err });
} else {
  // CPU 0: serve until every Worker has reported
  async function run(cpus, n, locked, host = { add: (a, b) => BigInt(a) + b, echo: (x) => x }, set = false) {
    const rpc = rpcBuffer(set ? cpus + 1 : 1), area = new SharedArrayBuffer(256), r = set ? new RpcSet(rpc, NAMES, () => {}) : new Rpc(rpc, NAMES, () => {});
    const ws = [...Array(cpus)].map((_, i) => new Worker(new URL(import.meta.url), { workerData: { rpc, area, cpu: i + 1, n, locked, set } }));
    const res = []; let left = cpus;
    ws.forEach((w) => w.once('message', (m) => { res.push(m); left--; }));
    while (left > 0) { if (!r.serve(host)) await new Promise((ok) => setImmediate(ok)); }
    await Promise.all(ws.map((w) => w.terminate()));
    return { res, served: (r as any).calls };
  }
  test('callers that hold the lock: every call made once, with its own arguments', async () => {
    const { res, served } = await run(6, 400, true);
    assert.deepEqual(res.map((x) => x.err), Array(6).fill(null));
    assert.equal(res.reduce((a, x) => a + x.bad, 0), 0);
    assert.equal(served, 6 * 400);
  });
  test('callers without the lock: the second caller is reported, with the call in flight and its stack (the boot failure)', async () => {
    const { res } = await run(6, 400, false);
    const errs = res.map((x) => x.err).filter(Boolean);
    assert.ok(errs.length > 0, 'no collision in 2400 unlocked calls');
    // (what is in flight is read without stopping its caller: it may be a moment old)
    assert.match(errs[0], /two callers.*add from cpu \d \(lock holder -1\) while cpu -?\d+ \(lock word \d+\) \w+, state [0-5]: /s);
    assert.equal(res.reduce((a, x) => a + x.bad, 0), 0, 'a call got another caller\'s arguments');
  });
  test('a slot per caller (RpcSet): callers without the lock all get their own answers, every call made once', async () => {
    const { res, served } = await run(6, 400, false, undefined, true);
    assert.deepEqual(res.map((x) => x.err), Array(6).fill(null));
    assert.equal(res.reduce((a, x) => a + x.bad, 0), 0);
    assert.equal(served, 6 * 400);
  });
  test('serve() entered again from inside a call does not make the call twice', async () => {
    let r2 = null, made = 0;
    const host = { add: (a, b) => { made++; r2?.serve(host); return BigInt(a) + b; }, echo: (x) => x };
    const rpc = rpcBuffer(), area = new SharedArrayBuffer(256); r2 = new Rpc(rpc, NAMES, () => {});
    const w = new Worker(new URL(import.meta.url), { workerData: { rpc, area, cpu: 1, n: 50, locked: true } });
    let done = null; w.once('message', (m) => { done = m; });
    while (!done) { if (!r2.serve(host)) await new Promise((ok) => setImmediate(ok)); }
    await w.terminate();
    assert.equal(done.err, null); assert.equal(done.bad, 0); assert.equal(made, 50);
  });
}
