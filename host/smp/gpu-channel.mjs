// The host GPU in a Worker of its own, for a kernel on several CPUs. host/gpu.mjs needs its thread's event loop: a
// read-back (mapAsync) completes there, and the canvas shows a frame only when that thread returns to it. CPU 0's Worker
// spends seconds at a time in the kernel (waiting for the kernel lock, idle, user code), so with the GPU there the guest
// polled a read-back that never finished and the display stopped. Here every CPU calls the GPU Worker directly, each in a
// slot of its own (host/smp/rpc.mjs RpcSet: a submit may be made without the kernel lock, host/smp/smp.mjs), and the GPU
// Worker answers from its event loop (Atomics.waitAsync on a doorbell word that every call bumps).
//
//   kernel side: const g = gpuChannel(sab, area, cpu)  ->  { present, surfaceCpu, submit, busy }   (createKernel's `gpu`)
//   GPU Worker:  serveGpu(sab, gpu)                    (gpu: host/gpu.mjs createGpu's object)
import { RpcSet, rpcBuffer } from './rpc.mjs';
import { MAX_CPUS } from './layout.mjs';

export const GPU_CALLS = ['present', 'surfaceCpu', 'submit'];
const SLOTS = MAX_CPUS, BYTES = rpcBuffer(1).byteLength;
// the slots, then the doorbell word
export const gpuChannelBuffer = () => new SharedArrayBuffer(SLOTS * BYTES + 8);
const doorbell = (sab) => new Int32Array(sab, SLOTS * BYTES, 1);

export function gpuChannel(sab, getArea, cpu, log) {
  const door = doorbell(sab);
  const rpc = new RpcSet(sab, GPU_CALLS, log, () => { Atomics.add(door, 0, 1); Atomics.notify(door, 0); });
  // (the area is passed for the lock check: a submit without the lock is marked as such by the caller, smp.mjs)
  const call = (id, a, unlocked = false) => rpc.call(getArea(), id, a, cpu, unlocked);
  return {
    present: (...a) => call(0, a) === 1,
    surfaceCpu: (...a) => call(1, a, unlockedSubmit(getArea(), cpu)) === 1,
    submit: (...a) => { call(2, a, unlockedSubmit(getArea(), cpu)); },
    busy: () => false,      // the GPU Worker's own event loop does that work: nothing for the kernel's loop to yield for
    rpc,
  };
}
const unlockedSubmit = (area, cpu) => !area || Atomics.load(area.i32, 0) !== 1 + cpu;

export async function serveGpu(sab, gpu, log) {
  const door = doorbell(sab), rpc = new RpcSet(sab, GPU_CALLS, log);
  const host = { present: (...a) => gpu.present(...a), surfaceCpu: (...a) => gpu.surfaceCpu(...a), submit: (...a) => { gpu.submit(...a); } };
  for (;;) {
    const d = Atomics.load(door, 0);
    if (rpc.serve(host)) continue;
    const w = Atomics.waitAsync(door, 0, d);
    if (w.async) await w.value;
  }
}
