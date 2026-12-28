// Host calls that only CPU 0's Worker can make (it owns the disk's sync handle, the GPU device, the network, the
// console). Another CPU that runs kernel code (so holds the kernel lock, or dropped it for this call: RpcSet) asks CPU 0 with
// XNU_SMP_RPC in its pending word and blocks; CPU 0 answers without the lock, wherever it is: kw_run returns, the wait
// for the lock and the idle wait end on the word's change (port/smp/xnu_smp.c, answer_unlocked()).
//
// CPU 0 must not sit in its event loop holding nothing else back: a Worker in `await` answers when its yield ends
// (serve() after each yield).
import { IRQ } from './layout.ts';

// States. A caller claims the slot (IDLE -> CLAIMED) before it writes anything, so a second caller can neither overwrite the
// call in flight nor go unnoticed; CPU 0 takes an ASKED call (ASKED -> SERVING) before it makes it, so it is made once.
const IDLE = 0, ASKED = 1, DONE = 2, THREW = 3, CLAIMED = 4, SERVING = 5;
const ARGS = 8, WHO = 2048, STATS = 16 * 8, KINDS = 32 * 2, BYTES = 16 + 8 * (ARGS + 1) + 1024 + 16 + WHO + 8 * STATS + 8 * KINDS;
const now = () => performance.timeOrigin + performance.now();   // the same clock in every Worker
const enc = new TextEncoder(), dec = new TextDecoder();
const RPC_TRACE = typeof process !== 'undefined' && process.env?.XNU_RPC_TRACE === '1';
export const rpcBuffer = (slots = 1) => new SharedArrayBuffer(BYTES * slots);
const lockHolder = (area: any): number => (area ? Number(Atomics.load(area.i32, 0)) - 1 : -2);   // xnu_smp_area.lock: 1 + the holder, 0 free

export class Rpc {
  wake: (() => void) | null;
  trace: boolean;
  ctl: Int32Array;
  val: BigInt64Array;
  msg: Uint8Array;
  meta: Int32Array;
  who: Uint8Array;
  stats: Float64Array;
  kinds: Float64Array;
  names: string[];
  calls: number;
  log: (s: string) => void;
  unlocked: number;
  error: any = null;
  // names: the calls, in the same order everywhere
  // wake: how a caller tells the server (default: XNU_SMP_RPC in CPU 0's pending word); a server that waits in its event loop
  // (host/smp/gpu-channel.ts) is woken by Atomics.notify on the state word instead
  // slot: which BYTES-sized part of sab (RpcSet below: one per caller CPU)
  constructor(sab: SharedArrayBuffer, names: string[], log: (s: string) => void = (s) => console.error(s), wake: (() => void) | null = null, slot = 0, trace = RPC_TRACE) {
    this.wake = wake; this.trace = !!trace;
    const o = slot * BYTES;
    this.ctl = new Int32Array(sab, o, 4);          // state, function, argument types (bit set: BigInt; bits 24..27 the count), result type
    this.val = new BigInt64Array(sab, o + 16, ARGS + 1);
    this.msg = new Uint8Array(sab, o + 16 + 8 * (ARGS + 1), 1024);
    this.meta = new Int32Array(sab, o + 16 + 8 * (ARGS + 1) + 1024, 4);  // the caller in flight: cpu, the lock word it saw, calls, its stack length
    this.who = new Uint8Array(sab, o + 16 + 8 * (ARGS + 1) + 1024 + 16, WHO);  // ... and its stack (for the report below)
    // per caller CPU: calls, ms waited, ms from asking until CPU 0 began the call, ms making it, calls waited over 1 ms, the
    // longest wait, and (slot 6) when CPU 0 began the call in flight
    this.stats = new Float64Array(sab, o + 16 + 8 * (ARGS + 1) + 1024 + 16 + WHO, STATS);
    this.kinds = new Float64Array(sab, o + 16 + 8 * (ARGS + 1) + 1024 + 16 + WHO + 8 * STATS, KINDS);   // per call: count, ms waited (all CPUs)
    this.names = names; this.calls = 0; this.log = log; this.unlocked = 0;
  }
  // a caller CPU's imports
  proxies(area, cpu = -1) {
    return Object.fromEntries(this.names.map((n, id) => [n, (...a) => this.call(area, id, a, cpu)]));
  }
  inFlight() {
    const n = Math.min(Atomics.load(this.meta, 3), WHO);
    return `cpu ${Atomics.load(this.meta, 0)} (lock word ${Atomics.load(this.meta, 1)}) ${this.names[this.ctl[1]] ?? '?'}, state ${Atomics.load(this.ctl, 0)}: ${n ? dec.decode(this.who.slice(0, n)) : ''}`;
  }
  // unlocked: a call made without the kernel lock on purpose (RpcSet: each caller its own slot)
  call(area, id, a, cpu = -1, unlocked = false) {
    const alen = a.length;
    if (alen > ARGS) throw new Error(`rpc ${this.names[id]}: ${alen} arguments`);
    const holder = lockHolder(area);
    if (area && !unlocked && holder !== cpu && this.unlocked++ < 5) {
      this.log(`rpc ${this.names[id]} from cpu ${cpu} without the kernel lock (holder ${holder}):\n${new Error().stack.split('\n').slice(2, 14).join('\n')}\n`);
    }
    if (Atomics.compareExchange(this.ctl, 0, IDLE, CLAIMED) !== IDLE) {
      throw new Error(`rpc: two callers (a host call without the kernel lock): ${this.names[id]} from cpu ${cpu} (lock holder ${holder}) while ${this.inFlight()}`);
    }
    let types = alen << 24;
    for (let i = 0; i < alen; i++) {
      const x = a[i];
      if (typeof x === 'bigint') { types |= 1 << i; this.val[i] = x; } else if (Number.isSafeInteger(x)) this.val[i] = BigInt(x); else { Atomics.store(this.ctl, 0, IDLE); throw new Error(`rpc ${this.names[id]}: argument ${x}`); }
    }
    this.ctl[1] = id; this.ctl[2] = types;
    if (this.trace) {
      const st = enc.encode(new Error().stack.split('\n').slice(2, 12).join('\n')).subarray(0, WHO);
      this.who.set(st); Atomics.store(this.meta, 3, st.length);
    } else if (Atomics.load(this.meta, 3) !== 0) {
      Atomics.store(this.meta, 3, 0);
    }
    Atomics.store(this.meta, 0, cpu); Atomics.store(this.meta, 1, holder + 1); Atomics.add(this.meta, 2, 1);
    const t0 = now();
    Atomics.store(this.ctl, 0, ASKED);
    if (this.wake) this.wake(); else area.raise(0, IRQ.RPC);
    for (let s; (s = Atomics.load(this.ctl, 0)) === ASKED || s === SERVING;) Atomics.wait(this.ctl, 0, s);
    const st2 = Atomics.load(this.ctl, 0), r = this.val[ARGS], t = this.ctl[3];
    const text = st2 === THREW ? dec.decode(this.msg.slice(4, 4 + new DataView(this.msg.buffer, this.msg.byteOffset).getUint32(0, true))) : null;
    if (st2 !== DONE && st2 !== THREW) throw new Error(`rpc ${this.names[id]}: state ${st2} after the call`);
    if (cpu >= 0 && cpu < 16) {
      const t1 = now(), w = t1 - t0, b = this.stats[cpu * 8 + 6], i = cpu * 8;
      if (id < 32) { this.kinds[2 * id]++; this.kinds[2 * id + 1] += w; }
      this.stats[i]++; this.stats[i + 1] += w; this.stats[i + 2] += b - t0; this.stats[i + 3] += t1 - b; if (w > 1) this.stats[i + 4]++; if (w > this.stats[i + 5]) this.stats[i + 5] = w;
    }
    Atomics.store(this.ctl, 0, IDLE);
    if (text !== null) throw new Error(`rpc ${this.names[id]}: ${text}`);
    return t === 0 ? undefined : t === 1 ? r : Number(r);
  }
  // per caller CPU, for a report line
  report() {
    const r = [];
    for (let c = 0; c < 16; c++) {
      const s = this.stats.subarray(c * 8, c * 8 + 8);
      if (s[0]) r.push(`cpu ${c}: ${s[0]} calls, waited ${s[1].toFixed(0)} ms (until CPU 0 began ${s[2].toFixed(0)}, making them ${s[3].toFixed(0)}), ${s[4]} over 1 ms, longest ${s[5].toFixed(1)} ms`);
    }
    const k = []; for (let id = 0; id < Math.min(32, this.names.length); id++) if (this.kinds[2 * id]) k.push(`${this.names[id]} ${this.kinds[2 * id]}/${this.kinds[2 * id + 1].toFixed(0)} ms`);
    if (k.length) r.push(`by call: ${k.join(', ')}`);
    return r.join('; ');
  }
  // CPU 0: make the call that is waiting, if one is
  serve(host) {
    if (Atomics.compareExchange(this.ctl, 0, ASKED, SERVING) !== ASKED) return false;
    const caller = Atomics.load(this.meta, 0); if (caller >= 0 && caller < 16) this.stats[caller * 8 + 6] = now();
    const n = this.names[this.ctl[1]], types = this.ctl[2], argc = types >>> 24, fn = host[n];
    const arg = (i) => (types & (1 << i) ? this.val[i] : Number(this.val[i]));
    let st = DONE;
    this.calls++;
    try {
      let r;
      if (argc === 0) r = fn();
      else if (argc === 1) r = fn(arg(0));
      else if (argc === 2) r = fn(arg(0), arg(1));
      else if (argc === 3) r = fn(arg(0), arg(1), arg(2));
      else if (argc === 4) r = fn(arg(0), arg(1), arg(2), arg(3));
      else if (argc === 5) r = fn(arg(0), arg(1), arg(2), arg(3), arg(4));
      else { const a = []; for (let i = 0; i < argc; i++) a.push(arg(i)); r = fn(...a); }
      if (r === undefined) this.ctl[3] = 0;
      else if (typeof r === 'bigint') { this.ctl[3] = 1; this.val[ARGS] = r; } else { this.ctl[3] = 2; this.val[ARGS] = BigInt(r); }
    } catch (e) {
      const u = enc.encode(String(e?.message ?? e)).subarray(0, 1000);
      new DataView(this.msg.buffer, this.msg.byteOffset).setUint32(0, u.length, true);
      this.msg.set(u, 4);
      st = THREW; this.error = e;                 // CPU 0 also ends (a halt, an error): its host decides
    }
    Atomics.store(this.ctl, 0, st);
    Atomics.notify(this.ctl, 0);
    return true;
  }
}

// A slot per caller CPU (slot c for CPU c; CPU 0's is unused): a CPU may then call without the kernel lock (host/smp/smp.ts
// drops it around the slow calls) while another one calls too. CPU 0 serves every slot.
export class RpcSet {
  slots: Rpc[];
  names: string[];
  error: any;
  constructor(sab: SharedArrayBuffer, names: string[], log: (s: string) => void = (s) => console.error(s), wake: (() => void) | null = null, trace = RPC_TRACE) {
    this.slots = [...Array(Math.floor(sab.byteLength / BYTES))].map((_, i) => new Rpc(sab, names, log, wake, i, trace));
    this.names = names; this.error = null;
  }
  get calls() { return this.slots.reduce((a, s) => a + s.calls, 0); }
  call(area, id, a, cpu, unlocked = false) { return this.slots[cpu].call(area, id, a, cpu, unlocked); }
  serve(host) {
    let any = false;
    for (const s of this.slots) {
      if (Atomics.load(s.ctl, 0) !== ASKED || !s.serve(host)) continue;
      any = true;
      if (s.error) { this.error ??= s.error; s.error = null; }
    }
    return any;
  }
  report() {
    const r = [], kinds = new Float64Array(KINDS);
    this.slots.forEach((s, c) => {
      const st = s.stats.subarray(c * 8, c * 8 + 8);
      if (st[0]) r.push(`cpu ${c}: ${st[0]} calls, waited ${st[1].toFixed(0)} ms (until CPU 0 began ${st[2].toFixed(0)}, making them ${st[3].toFixed(0)}), ${st[4]} over 1 ms, longest ${st[5].toFixed(1)} ms`);
      s.kinds.forEach((v, i) => { kinds[i] += v; });
    });
    const k = []; for (let id = 0; id < Math.min(32, this.names.length); id++) if (kinds[2 * id]) k.push(`${this.names[id]} ${kinds[2 * id]}/${kinds[2 * id + 1].toFixed(0)} ms`);
    if (k.length) r.push(`by call: ${k.join(', ')}`);
    return r.join('; ');
  }
}

// which of host/kernel.ts's imports go to CPU 0; the rest is per CPU (registers, time, fibers) or pure
export const CPU0_CALLS = ['halt', 'ramdisk_size', 'ramdisk_read', 'disk_size', 'disk_readonly', 'disk_read', 'disk_write', 'disk_readv', 'disk_writev', 'console_write', 'console_read',
  'fb_present', 'fb_present_surface', 'fb_layer', 'surface_cpu', 'input_events', 'gpu_present', 'gpu_submit', 'net_mac', 'net_send', 'net_recv', 'random_bytes'];
