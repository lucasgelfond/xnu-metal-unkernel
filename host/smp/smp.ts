// Several CPUs in host/kernel.ts: what differs from one (docs/smp-plan-2.md). createKernel({ smp }) with
//   CPU 0:  { cpu: 0, ncpus, others: { kernel, kwemu, env } }   the bytes of xnu-cpu.wasm and kwemu-cpu.wasm (boot-iter.sh)
//   others: { cpu, ncpus, memory, shared }                      made by startOthers(), in host/smp/kernel-cpu.ts
// and nothing of this is made without `smp`.
import { SmpArea, G, IRQ, CPU0, CPU_SIZE, C, MAX_CPUS } from './layout.ts';
import { makeClock, clockBase } from './clock.ts';
import { RpcSet, rpcBuffer, CPU0_CALLS } from './rpc.ts';
import { CpuPool } from './cpus.ts';
import { funcSigCodes } from '../wasmsig.ts';

// a host call in XNU_SMP_HOST_UNLOCKED made without the lock only when this says so: gpu_submit only as XNUWasmGPU's doorbell
// (externalMethod: a user client's thread; an arena), not for its range calls (arena 0), which come with IOKit locks held
const UNLOCKED_WHEN = { gpu_submit: (a) => BigInt(a[2]) !== 0n };
const NONE = -1n;                                   // a deadline of all ones: no timer
const START = 0, READY = 16, DEAD = 32;             // words of shared.ctl, one per CPU each
// shared.snap (snapshots, below): control words, then a slot of SLOT bytes for each CPU (a length and JSON)
const WANT = 0, DONE = 1, RESUME = 2, PARKED = 16, SLOT = 64 * 1024, SNAP_BYTES = 256 + MAX_CPUS * SLOT;

export class Smp {
  cpu: number;
  ncpus: number;
  ex: () => Record<string, any>;
  log: (s: string) => void;
  others: any;
  env: Record<string, any>;
  fuzz: number;
  fault: number;
  shared: any;
  ctl: Int32Array;
  snap: Int32Array;
  epoch: number;
  rpc: RpcSet;
  unlockedCalls: Set<string>;
  imports: Record<string, any>;
  area: SmpArea | null;
  started: boolean;
  pool: CpuPool | null;
  stopped: any;
  now24MHz: () => number;
  now24MHzBig: () => bigint;
  sysregOptions: Record<string, any>;
  serveRpc: (() => void) | null = null;
  memory: WebAssembly.Memory | null = null;
  kw: any = null;
  last: { now: number; c: number[][] } | null = null;
  dropped: boolean = false;
  _kw: any = null;
  _lastSnap: any = null;
  _compiledOthers: Promise<any> | null = null;
  _runStats: any = null;
  constructor(o: any, exports: () => Record<string, any>, log: (s: string) => void) {
    this.cpu = o.cpu; this.ncpus = o.ncpus; this.ex = exports; this.log = log; this.others = o.others ?? null; this.env = o.env ?? {}; this.fuzz = Number(o.fuzz ?? 0) | 0; this.fault = Number(o.fault ?? 0) | 0;
    this.shared = o.shared ?? { rpc: rpcBuffer(MAX_CPUS), clock: new SharedArrayBuffer(8), ctl: new SharedArrayBuffer(256), base: clockBase(), gpu: o.gpuChannel ?? null, snap: new SharedArrayBuffer(SNAP_BYTES) };
    this.ctl = new Int32Array(this.shared.ctl);
    this.snap = new Int32Array(this.shared.snap, 0, 64);
    this.epoch = 0;
    const rpcTrace = o.env?.XNU_RPC_TRACE !== undefined ? o.env.XNU_RPC_TRACE === '1' : undefined;
    this.rpc = new RpcSet(this.shared.rpc, CPU0_CALLS, (t) => this.log(t), null, rpcTrace);
    // host calls made without the kernel lock (XNU_SMP_HOST_UNLOCKED: a comma list, '' for none); see hook()
    this.unlockedCalls = new Set((o.env?.XNU_SMP_HOST_UNLOCKED ?? 'disk_read,disk_write,disk_readv,disk_writev,gpu_submit,surface_cpu').split(',').filter(Boolean));
    this.imports = o.memory ? { env: { memory: o.memory } } : {};
    this.area = null; this.started = false; this.pool = null; this.stopped = null;
    const clock = makeClock({ shared: new BigInt64Array(this.shared.clock), base: this.shared.base, skew: () => this.area?.skew ?? 0n });
    this.now24MHz = () => Number(clock());
    this.now24MHzBig = clock;
    this.sysregOptions = {
      cpu: this.cpu,
      now24MHzBig: clock,
      irqLine: () => this.area !== null && (this.area.pending(this.cpu) & (IRQ.IPI | IRQ.IPI_DEFER | IRQ.DEVICE)) !== 0,
      onDeadline: (d) => { if (this.area) Atomics.store(this.area.i64, (CPU0 + this.cpu * CPU_SIZE + C.deadline) / 8, d ?? NONE); },
    };
  }
  // the kernel's imports: calls for CPU 0 from the others; the few that only a kernel for several CPUs has
  hook(host, { sysregs, realtime, GuestHalt }) {
    // CPU 0 serves the others' calls with its host's own functions (not the wrappers below), and without the lock
    const own = Object.create(host);
    host.rpc_serve = () => {
      this.rpc.serve(own);
      const e = this.rpc.error;
      if (e) { this.rpc.error = null; if (e instanceof GuestHalt) throw e; this.log(`smp: host call for another CPU failed: ${e.message}`); }
    };
    this.serveRpc = host.rpc_serve;
    host.now_ticks = () => BigInt(Math.floor(performance.now() * 24000));
    host.cpu_stop = () => { throw new GuestHalt('another CPU ended'); };
    host.cpu_start = (cpu) => {
      // Secondary Workers may still be finishing instantiation (overlapped with arm_init); wait if needed.
      while (!Atomics.load(this.ctl, READY + cpu) && !Atomics.load(this.ctl, DEAD + cpu)) {
        Atomics.wait(this.ctl, READY + cpu, 0, 50);
      }
      this.check();
      Atomics.store(this.ctl, START + cpu, 1);
      Atomics.notify(this.ctl, START + cpu);
    };
    host.idle_timeout = (allIdle) => {
      if (allIdle && !realtime()) {
        const ex = this.ex(), min = BigInt.asUintN(64, ex.xnu_smp_min_deadline()), now = sysregs.counter();   // (the deadlines are in this CPU's counter's terms: after a resume that is the clock plus the sysregs' own offset)
        if (min !== 0xffffffffffffffffn && min > now) ex.xnu_smp_clock_jump(min - now);
      }
      const t = sysregs.untilTimer();
      if (t === 0n) return 0n;
      // CPU 0 also answers its event loop (the fiber loop yields between switches): not for longer than 20 ms
      const ns = t === null ? null : t * 125n / 3n;
      if (this.cpu === 0) return ns === null || ns > 20000000n ? 20000000n : ns;
      return ns === null ? -1n : ns;
    };
    // (with a GPU Worker, host/smp/gpu-channel.ts, the GPU's calls go there directly: this CPU's createKernel got its channel)
    const direct = this.shared.gpu ? ['gpu_present', 'gpu_submit', 'fb_present_surface', 'surface_cpu'] : [];
    if (this.cpu !== 0) this.rpc.names.forEach((n, id) => { if (!direct.includes(n)) host[n] = this.unlockedCalls.has(n) ? (...a) => this.rpc.call(this.area, id, a, this.cpu, true) : (...a) => this.rpc.call(this.area, id, a, this.cpu); });
    // Slow host calls without the kernel lock (disk reads and writes: the kernel waited for them holding it, so with 4 CPUs every
    // other CPU's kernel entry queued behind a disk read). Safe where XNU may block: wd_strategy and wd_rw (port/bsd-wasm/wasm_disk.c)
    // run in a thread that holds no spin lock; the buffer is busy (B_BUSY / the UPL's pages) for this I/O, so no other CPU maps,
    // moves or reads it meanwhile, and the driver's own state is read-only after attach. The kernel's per-CPU words go with the
    // lock (xnu_smp_unlock saves them, xnu_smp_lock restores them). A call made without holding the lock (CPU 0 serving, boot)
    // is made as it is.
    if (this.ncpus > 1) for (const n of this.unlockedCalls) {
      const f = host[n];
      if (typeof f !== 'function') continue;
      if (this.cpu === 0) Object.defineProperty(own, n, { value: f, configurable: true });
      const only = n === 'gpu_submit' && this.env.XNU_SMP_GPU_RANGE_UNLOCKED !== '0' ? null : UNLOCKED_WHEN[n];
      host[n] = (...a) => {
        if (Atomics.load(this.area.i32, G.lock / 4) !== 1 + this.cpu || (only && !only(a))) return f(...a);
        const ex = this.ex();
        ex.xnu_smp_unlock();
        const r = f(...a);
        ex.xnu_smp_lock();
        return r;
      };
    }
  }
  attach(memory) {
    const ex = this.ex();
    if (!ex.xnu_smp_area || !ex.xnu_wasm_ncpus) throw new Error('smp: this kernel is not built for several CPUs (XNU_SMP=1)');
    this.memory = memory;
    this.area = new SmpArea(memory, ex.xnu_smp_area.value);
    if (this.cpu === 0) {
      new Uint32Array(memory.buffer, Number(ex.xnu_wasm_ncpus.value), 1)[0] = this.ncpus;
      this.area.i32[G.fuzz / 4] = this.fuzz; this.area.i32[G.fault / 4] = this.fault;
    }
  }
  kwemu(kw) { this.kw = kw; }
  timeRuns(kwImports, env) {
    if (!env.XNU_KW_STATS) return;
    const run = kwImports.kw_run, at = (CPU0 + this.cpu * CPU_SIZE + C.tUser) / 8;
    kwImports.kw_run = (cpu, regs) => { const t = performance.now(), k = run(cpu, regs); this.area.i64[at] += BigInt(Math.round((performance.now() - t) * 24000)); return k; };
  }
  // since the last call: share of each CPU's time in user code, waiting for the kernel lock, idle, and the rest (kernel and host)
  shares() {
    const now = performance.now(), l = this.last, cur = { now, c: [...Array(this.ncpus).keys()].map((c) => [C.tUser, C.tLock, C.tIdle, C.tHold].map((f) => Number(this.area.i64[(CPU0 + c * CPU_SIZE + f) / 8]))) };
    this.last = cur;
    const dt = (now - (l?.now ?? 0)) * 24000;
    // held: the share of the time that some CPU held the kernel lock (XNU_SMP_HOLD kernels; 0 otherwise)
    const held = cur.c.reduce((a, v, c) => a + v[3] - (l?.c[c][3] ?? 0), 0);
    return `held ${(100 * held / dt).toFixed(0)} % | ` + cur.c.map((v, c) => { const p = v.map((x, i) => (100 * (x - (l?.c[c][i] ?? 0))) / dt); return `cpu${c} user ${p[0].toFixed(0)} lock ${p[1].toFixed(0)} idle ${p[2].toFixed(0)} kernel ${(100 - p[0] - p[1] - p[2]).toFixed(0)}`; }).join(' | ');
  }
  // Compile xnu-cpu.wasm and kwemu-cpu.wasm once on CPU 0 so secondary Workers share the compiled
  // WebAssembly.Module instead of copying ~28 MiB and recompiling per CPU. Can run in parallel with CPU 0's own compile.
  precompile() {
    if (this.cpu !== 0 || this.ncpus < 2 || !this.others) return null;
    if (!this._compiledOthers) {
      const o = this.others;
      if (o.kernel instanceof WebAssembly.Module && !o.kernelSigs) throw new Error('smp: kernelSigs is required when others.kernel is a precompiled WebAssembly.Module');
      const sigs = o.kernelSigs ?? funcSigCodes(o.kernel);
      this._compiledOthers = Promise.all([
        o.kernel instanceof WebAssembly.Module ? o.kernel : WebAssembly.compile(o.kernel),
        o.kwemu instanceof WebAssembly.Module ? o.kwemu : WebAssembly.compile(o.kwemu),
      ]).then(([kernel, kwemu]) => ({ ...o, kernel, kwemu, kernelSigs: sigs }));
    }
    return this._compiledOthers;
  }
  // CPU 0, before boot(): spawn a Worker for each other CPU so their instantiation overlaps with arm_init().
  // cpu_start() waits on READY + cpu if any Worker hasn't finished yet; waitReady=true blocks here (used on snapshot resume).
  async startOthers(waitReady = true) {
    this.started = true;
    if (this.ncpus < 2) return;
    const compiled = await this.precompile();
    this.pool = new CpuPool({
      entry: new URL('./kernel-cpu.ts', import.meta.url),
      payload: { ...compiled, ncpus: this.ncpus, memory: this.memory, shared: this.shared },
      onError: (cpu, e) => { this.log(`smp: cpu ${cpu}: ${e.stack ?? e.message}`); Atomics.store(this.ctl, DEAD + cpu, 1); Atomics.notify(this.ctl, READY + cpu); },
    });
    await Promise.all([...Array(this.ncpus - 1)].map((_, i) => this.pool.start(i + 1)));
    if (waitReady) {
      while (![...Array(this.ncpus).keys()].slice(1).every((c) => Atomics.load(this.ctl, READY + c) || Atomics.load(this.ctl, DEAD + c))) await new Promise((r) => setTimeout(r, 1));
      this.check();
    }
    this.log(`smp: ${this.ncpus} CPUs (${this.ncpus - 1} Workers ${waitReady ? 'ready' : 'started'})`);
  }
  // others: instantiated; wait for cpu_start()
  waitForStart() {
    Atomics.store(this.ctl, READY + this.cpu, 1);
    Atomics.notify(this.ctl, READY + this.cpu);
    while (!Atomics.load(this.ctl, START + this.cpu)) Atomics.wait(this.ctl, START + this.cpu, 0);
  }
  secondaryStart() {
    const ex = this.ex();
    this.kw.exports.__stack_pointer.value = ex.xnu_wasm_kwemu_stack_top(this.cpu);
    ex.__stack_pointer.value = ex.xnu_wasm_boot_stack_top(this.cpu);
    return ex.xnu_wasm_secondary_start(this.cpu);
  }
  // ---- Snapshots of several CPUs (docs/smp-log.md "Snapshots with several CPUs").
  // A snapshot needs every CPU at a point where its whole state is in linear memory: at a fiber switch (a suspended kernel thread). CPU 0
  // (which takes the snapshot) calls requestStop(): it sets xnu_smp_area.snap_req, which the kernel looks at where a CPU would otherwise
  // run user code or idle (xnu_wasm_snap_park: a switch of the thread to itself), and sends every CPU an IPI so that it gets there. Each
  // further CPU's fiber loop then calls park(): it drops the kernel lock, leaves its host-side state (its fiber, its system registers)
  // in its slot of shared.snap, and waits. stopWorld() (CPU 0, at its own switch) waits until all of them have, serving their host calls.
  // After the snapshot resumeWorld() lets them go. A resume starts the same Workers: stageResume() (CPU 0) fills the slots,
  // startResumed() starts them, and each one's fiber loop calls takeResume().
  stopWanted() { return Atomics.load(this.snap, WANT) !== Atomics.load(this.snap, DONE); }
  requestStop() {
    if (this.ncpus < 2) return;
    this.epoch = Atomics.add(this.snap, WANT, 1) + 1;
    Atomics.store(this.area.i32, G.snap / 4, 1);
    for (let c = 0; c < this.ncpus; c++) this.area.raise(c, IRQ.IPI);
  }
  slotWrite(cpu, obj) {
    const u = new TextEncoder().encode(JSON.stringify(obj));
    if (u.length > SLOT - 8) throw new Error(`smp: the state of cpu ${cpu} is ${u.length} bytes`);
    const o = 256 + cpu * SLOT;
    new Uint8Array(this.shared.snap, o + 4, u.length).set(u);
    new Int32Array(this.shared.snap, o, 1)[0] = u.length;
  }
  slotRead(cpu) {
    const o = 256 + cpu * SLOT, n = new Int32Array(this.shared.snap, o, 1)[0];
    return JSON.parse(new TextDecoder().decode(new Uint8Array(this.shared.snap, o + 4, n).slice()));
  }
  // CPU 0, at a fiber switch: until every other CPU has parked (the kernel lock is free meanwhile, so that they can get to a switch). -> their states
  stopWorld(limitMs = 120000) {
    const ex = this.ex(), held = Atomics.load(this.area.i32, 0) === 1 + this.cpu, irq = this.area.cpu32(0, C.irq), t0 = performance.now();
    if (held) ex.xnu_smp_unlock();
    try {
      for (;;) {
        Atomics.and(this.area.i32, irq, ~(IRQ.RPC | IRQ.KICK));
        this.serveRpc();
        this.check();
        let n = 0;
        for (let c = 1; c < this.ncpus; c++) if (Atomics.load(this.snap, PARKED + c) === this.epoch) n++;
        if (n === this.ncpus - 1) break;
        if (performance.now() - t0 > limitMs) throw new Error(`smp: ${this.ncpus - 1 - n} of the other CPUs did not stop in ${limitMs / 1000} s (parked: ${[...Array(this.ncpus).keys()].map((c) => Atomics.load(this.snap, PARKED + c)).join(',')})`);
        Atomics.wait(this.area.i32, irq, Atomics.load(this.area.i32, irq) & ~(IRQ.RPC | IRQ.KICK), 1);
      }
    } finally { if (held) ex.xnu_smp_lock(); }
    this.stopped = [null, ...[...Array(this.ncpus).keys()].slice(1).map((c) => this.slotRead(c))];
    return this.stopped;
  }
  // CPU 0: the snapshot is taken (or not): let the others go on
  resumeWorld() {
    if (this.ncpus < 2) return;
    this.stopped = null;
    Atomics.store(this.area.i32, G.snap / 4, 0);
    Atomics.store(this.snap, DONE, Atomics.load(this.snap, WANT));
    Atomics.notify(this.snap, DONE);
  }
  // another CPU, at a fiber switch with the lock: stops until resumeWorld(). state(): what the host holds for this CPU
  park(to, state) {
    const ex = this.ex(), epoch = Atomics.load(this.snap, WANT), held = Atomics.load(this.area.i32, 0) === 1 + this.cpu;
    if (held) ex.xnu_smp_unlock();
    this.slotWrite(this.cpu, { to: to.toString(), ...state() });
    Atomics.store(this.snap, PARKED + this.cpu, epoch);
    for (let d; (d = Atomics.load(this.snap, DONE)) < epoch;) Atomics.wait(this.snap, DONE, d, 100);
    if (held) ex.xnu_smp_lock();
  }
  // CPU 0, restore(): what each further CPU is to start with (their saved states, CPU 0's clock offset)
  stageResume(cpus, skew) {
    for (let c = 1; c < this.ncpus; c++) this.slotWrite(c, { ...cpus[c], skew });
    Atomics.store(this.snap, RESUME, 1);
  }
  startResumed() {
    for (let c = 1; c < this.ncpus; c++) { Atomics.store(this.ctl, START + c, 1); Atomics.notify(this.ctl, START + c); }
  }
  // a further CPU after waitForStart(): the state to resume with, or null (a normal boot); it also attaches this instance as the CPU
  takeResume() {
    if (!Atomics.load(this.snap, RESUME)) return null;
    const ex = this.ex(), st = this.slotRead(this.cpu);
    ex.xnu_smp_attach(this.cpu);
    this.kw.exports.__stack_pointer.value = ex.xnu_wasm_kwemu_stack_top(this.cpu);
    return st;
  }
  // the machine has ended (CPU 0): the other Workers with it
  stop() { for (let c = 1; c < this.ncpus; c++) this.area?.raise(c, IRQ.STOP); return this.pool?.stop(); }
  // XNU_KW_STATS: what the CPUs did (port/smp/xnu_smp.h counters)
  report() {
    const f = this.kw?.exports.kw_debug_counts;     // a kwemu that counts (rows of 16 words per CPU)
    if (f) { const p = Number(f()); for (let c = 0; c < this.ncpus; c++) this.log(`[kwcounts] cpu ${c}: ${[...new BigUint64Array(this.memory.buffer, p + c * 128, 16)].map(Number).join(' ')}`); }
    for (let c = 0; c < this.ncpus; c++) this.log(`[smp] cpu ${c}: ${JSON.stringify(this.area.counters(c))}`);
    const r = this.rpc.report(); if (r) this.log(`[rpc] ${r}`);
  }
  died(e) { Atomics.store(this.ctl, DEAD + this.cpu, 1); Atomics.notify(this.ctl, START + this.cpu); if (this.area) for (let c = 0; c < this.ncpus; c++) this.area.raise(c, IRQ.STOP); return e; }
  // a CPU that ended takes the machine with it
  check() { for (let c = 0; c < this.ncpus; c++) if (c !== this.cpu && Atomics.load(this.ctl, DEAD + c)) throw new Error(`smp: cpu ${c} ended`); }
  // CPU 0's event loop turns without the kernel lock (between two fiber switches: no kernel stack is live)
  // (before xnu_wasm_start() has taken it, there is nothing to drop)
  yieldBegin() { this.dropped = this.cpu === 0 && Atomics.load(this.area.i32, 0) === 1; if (this.dropped) this.ex().xnu_smp_unlock(); }
  yieldEnd() { if (this.dropped) this.ex().xnu_smp_lock(); }
}
