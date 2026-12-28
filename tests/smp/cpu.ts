// A CPU of the port/smp tests: an instance of smptest.wasm on the shared memory.
import { SmpArea } from '../../host/smp/layout.ts';
import { Rpc, rpcBuffer } from '../../host/smp/rpc.ts';
import { makeClock } from '../../host/smp/clock.ts';
export { rpcBuffer };
export const NAMES = ['device_call', 'boom'];
export function instance({ cpu, module, memory, rpcSab, hostCalls = null }) {
  let ex, area;
  const rpc = new Rpc(rpcSab, NAMES);
  const host = { device_call: (x) => x + 1, boom: () => { throw new Error('boom'); }, ...hostCalls };
  const imports = {
    env: { memory },
    xnu_smp: {
      flush_range: (s, e) => ex.tlb_flush_range(s, e), flush_all: () => ex.tlb_flush_all(),
      rpc_serve: () => { rpc.serve(host); },
      now: () => BigInt(Math.floor(performance.now() * 24000)),
      stopped: () => { throw new Error('stopped'); },
      fail: (p, a, b) => { const u = new Uint8Array(memory.buffer); let e = Number(p); while (u[e]) e++; throw new Error(`${new TextDecoder().decode(u.slice(Number(p), e))} (${a}, ${b})`); },
    },
    test: { device_call: (x) => (cpu === 0 ? host.device_call(x) : rpc.call(area, 0, [x])) },
  };
  ex = new WebAssembly.Instance(module, imports).exports;
  ex.__stack_pointer.value = BigInt(ex.__heap_base.value) + BigInt((cpu + 1) * 65536);
  area = new SmpArea(memory, ex.xnu_smp_area.value);
  return { ex, area, rpc, host };
}
export async function run(ctx) {
  const { ex, rpc, host } = instance(ctx);
  if (ctx.clock) {
    const clock = makeClock({ shared: new BigInt64Array(ctx.clock), base: ctx.clockBase });
    const last = new BigInt64Array(ctx.clock, 8, 1);
    let bad = 0;
    for (let i = 0; i < ctx.n; i++) { const seen = Atomics.load(last, 0), t = clock(); if (t < seen) bad++; Atomics.store(last, 0, t); }
    return bad;
  }
  ex.xnu_smp_attach(ctx.cpu);
  const go = new Int32Array(ctx.go);
  Atomics.add(go, 1, 1); Atomics.notify(go, 1);
  Atomics.wait(go, 0, 0);
  const job = ctx.jobs[ctx.cpu], r = ex[job[0]](...job.slice(1));
  Atomics.add(go, 2, 1);
  // CPU 0 outlives its job: it answers the others' host calls (its event loop would, as after a yield)
  while (ctx.cpu === 0 && Atomics.load(go, 2) < ctx.jobs.length) { rpc.serve(host); Atomics.wait(go, 3, 0, 1); }
  return typeof r === 'bigint' ? Number(r) : r;
}
