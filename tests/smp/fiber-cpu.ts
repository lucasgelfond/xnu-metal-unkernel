// One Worker of fiber.test.ts: takes turns with the others; in its turns it continues the fiber from wherever it was left.
export function fiberHost(module, memory) {
  let ex, running = null;
  const host = { fiber_switch(f) {
    if (ex.asyncify_get_state() === 2) { ex.asyncify_stop_rewind(); return; }
    const v = new DataView(memory.buffer);
    v.setBigUint64(Number(f) + 16, ex.__stack_pointer.value, true);
    v.setBigUint64(Number(f), BigInt(Number(f) + 48), true);   // cur: the save area (struct fiber)
    ex.asyncify_start_unwind(f);
  } };
  ex = new WebAssembly.Instance(module, { env: { memory }, host, xnu_smp: { flush_range() {}, flush_all() {}, rpc_serve() {}, stopped() {}, now: () => 0n, fail() { throw new Error('xnu_smp_fail'); } } }).exports;
  // one step: run or continue fiber f until it switches away or ends; returns true when it has ended
  const step = (f) => {
    const v = new DataView(memory.buffer);
    ex.__stack_pointer.value = v.getBigUint64(Number(f) + 16, true);
    const started = v.getBigUint64(Number(f) + 24, true);
    if (started === 2n) ex.asyncify_start_rewind(f);
    ex.fiber_entry(f);
    if (ex.asyncify_get_state() === 1) { ex.asyncify_stop_unwind(); new DataView(memory.buffer).setBigUint64(Number(f) + 24, 2n, true); return false; }
    return true;
  };
  return { ex, step };
}
export async function run({ cpu, module, memory, turn, cpus, fibers }) {
  const { step } = fiberHost(module, memory);
  const t = new Int32Array(turn);
  let steps = 0;
  for (;;) {
    while (Atomics.load(t, 0) % cpus !== cpu && !Atomics.load(t, 1)) Atomics.wait(t, 0, Atomics.load(t, 0), 5);
    if (Atomics.load(t, 1)) return steps;
    let left = 0;
    for (const f of fibers) { if (new DataView(memory.buffer).getBigUint64(Number(f) + 24, true) !== 1n) { left++; if (!step(f)) steps++; } }
    if (!left) Atomics.store(t, 1, 1);
    Atomics.add(t, 0, 1); Atomics.notify(t, 0);
  }
}
