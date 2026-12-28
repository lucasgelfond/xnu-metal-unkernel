// struct xnu_smp (port/smp/xnu_smp.h) as JavaScript sees it. Off unless something imports it: the one-CPU host does not.
export const IRQ = { IPI: 1, IPI_DEFER: 2, DEVICE: 4, FLUSH: 8, KICK: 16, RPC: 32, STOP: 64 };
export const MAX_CPUS = 16, CPU_SIZE = 512, CPU0 = 256;
export const G = { lock: 0, lockGen: 4, waiters: 8, ncpus: 12, rpcState: 16, unchecked: 20, skew: 24, fuzz: 108, fault: 112, snap: 252 };
export const C = { irq: 0, inUser: 4, flushReq: 8, flushAck: 12, wantLock: 16, idle: 20, online: 24, deadline: 32, root: 40,
  nLock: 160, nLockWait: 168, nYield: 176, nFlushSent: 184, nFlushWait: 192, nFlushDone: 200, nIdle: 208, nFlushAll: 224, tLock: 232, tIdle: 240, tUser: 248, tHold: 64, nHandoff: 80, tGap: 88 };

// memory: the kernel's shared WebAssembly.Memory; at: address of xnu_smp_area
export class SmpArea {
  memory: WebAssembly.Memory;
  at: number;
  i32: Int32Array;
  i64: BigInt64Array;
  constructor(memory: WebAssembly.Memory, at: number | bigint) {
    if (!(memory.buffer instanceof SharedArrayBuffer)) throw new Error('smp: the kernel memory is not shared');
    this.memory = memory; this.at = Number(at);
    this.i32 = new Int32Array(memory.buffer, this.at, (CPU0 + MAX_CPUS * CPU_SIZE) / 4);
    this.i64 = new BigInt64Array(memory.buffer, this.at, (CPU0 + MAX_CPUS * CPU_SIZE) / 8);
  }
  get ncpus() { return Atomics.load(this.i32, G.ncpus / 4); }
  cpu32(c: number, f: number) { return (CPU0 + c * CPU_SIZE + f) / 4; }
  raise(c: number, bits: number) { const i = this.cpu32(c, C.irq); Atomics.or(this.i32, i, bits); Atomics.notify(this.i32, i, 1); }
  pending(c: number) { return Atomics.load(this.i32, this.cpu32(c, C.irq)); }
  get skew() { return Atomics.load(this.i64, G.skew / 8); }
  counters(c: number) {
    const r: Record<string, number> = {};
    for (const k of ['nLock', 'nLockWait', 'nYield', 'nFlushSent', 'nFlushWait', 'nFlushDone', 'nIdle', 'nFlushAll', 'tLock', 'tHold', 'nHandoff', 'tGap'] as const) r[k] = Number(this.i64[(CPU0 + c * CPU_SIZE + C[k]) / 8]);
    return r;
  }
}
