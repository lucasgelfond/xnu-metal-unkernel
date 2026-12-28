// host/smp/gpu-channel.ts: CPUs (Workers) call the GPU Worker's server at once, without a kernel lock (a slot each, a doorbell).
// node --test tests/smp/gpu-channel.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker, isMainThread, workerData, parentPort } from 'node:worker_threads';
import { gpuChannel, gpuChannelBuffer, serveGpu } from '../../host/smp/gpu-channel.ts';

if (!isMainThread) {
  const { sab, cpu, n } = workerData, g = gpuChannel(sab, () => null, cpu, () => {});
  let bad = 0, err = null;
  try {
    for (let i = 0; i < n; i++) {
      g.submit(BigInt(cpu), BigInt(i), 1n, 0n);
      if (g.present(BigInt(i + cpu)) !== ((i + cpu) % 2 === 0)) bad++;
    }
  } catch (e) { err = String(e.message); }
  parentPort.postMessage({ bad, err });
} else {
  test('6 CPUs submit at once: every call served once, in each CPU\'s order, answers to the right caller', async () => {
    const sab = gpuChannelBuffer(), seen = new Map(), last = new Map();
    let outOfOrder = 0;
    const gpu = {
      submit: (cpu, i) => { const c = Number(cpu), k = Number(i); if ((last.get(c) ?? -1) !== k - 1) outOfOrder++; last.set(c, k); seen.set(c, (seen.get(c) ?? 0) + 1); },
      present: (x) => Number(x) % 2 === 0, surfaceCpu: () => false,
    };
    serveGpu(sab, gpu, () => {});
    const ws = [1, 2, 3, 4, 5, 6].map((cpu) => new Worker(new URL(import.meta.url), { workerData: { sab, cpu, n: 300 } }));
    const res = await Promise.all(ws.map((w) => new Promise<any>((ok) => w.once('message', ok))));
    await Promise.all(ws.map((w) => w.terminate()));
    assert.deepEqual(res.map((r) => r.err), Array(6).fill(null));
    assert.equal(res.reduce((a, r) => a + r.bad, 0), 0);
    assert.equal(outOfOrder, 0);
    assert.deepEqual([...seen.values()], Array(6).fill(300));
  });
}
