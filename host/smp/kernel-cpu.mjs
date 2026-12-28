// The Worker of a further CPU: an instance of the kernel (xnu-cpu.wasm: memory imported, no data) and of kwemu
// (kwemu-cpu.wasm) on CPU 0's memory; it waits for xnu_host.cpu_start, then runs its own fiber loop.
import { createKernel } from '../kernel.mjs';

export async function run({ cpu, ncpus, memory, shared, kernel, kwemu, kernelSigs = null, env, log }) {
  let print = log;
  if (typeof process !== 'undefined' && process.versions?.node) { const fs = await import('node:fs'); print = (s) => fs.writeSync(2, `[cpu${cpu}] ${s}`); }
  // the host GPU's own Worker (host/smp/gpu-channel.mjs), when CPU 0 made one: called from here directly
  let k = null;
  const gpu = shared.gpu ? (await import('./gpu-channel.mjs')).gpuChannel(shared.gpu, () => k?.smp?.area, cpu, print) : null;
  k = await createKernel({ kernel, kwemu, kernelSigs, env: { ...env, XNU_BOOTARGS: undefined, XNU_BOOTARGS_DROP: undefined, XNU_POKE: undefined, XNU_TIMEOUT: '0' }, print, smp: { cpu, ncpus, memory, shared }, gpu });
  try {
    k.smp.waitForStart();
    return String(await k.boot());
  } finally { k.smp.died(); }
}
