// The xnu-wasm host: everything the kernel module imports (xnu_host.*),
// kernel threads as fibers (Asyncify), and kwemu (the user-mode CPU, a second
// module over the kernel's memory). Platform-neutral: the Node CLI
// (tools/xnu-node/run.ts) and the browser Worker (web/worker.ts) both use
// it and only supply bytes, a console sink and a disk.
//
//   const k = await createKernel({ kernel, kwemu, ramdisk, disk, env, print });
//   k.selfTest(); const result = k.boot();
//
// kernel, kwemu: module bytes (Uint8Array). ramdisk: Uint8Array or null.
// disk: a raw block device or null: { size, ro, read(u8, pos) -> bytes read,
// write(u8, pos) -> bytes written } (Node: a file descriptor; browser: an OPFS
// FileSystemSyncAccessHandle; both synchronous, like the kernel's disk calls).
// A GPT image exposes its first HFS+ partition (hfsVolume below).
// env: the XNU_* knobs (Node: process.env; browser: the page's query string).
// print(text): console output, also the host's own messages.
// input(): the console's next input byte, or -1 (polled by XNU's serial
// driver, pexpert/arm/pe_serial.c wasm_serial_*).
import { makeSysregs } from './sysregs.ts';
import { funcSigCodes } from './wasmsig.ts';
import { CPU0, CPU_SIZE, C } from './smp/layout.ts';
import { createWasmSha256 } from './sha256-wasm.ts';

class Unimplemented extends Error {}
// the guest halted (xnu_host.halt): ends the run cleanly, not an error
class GuestHalt extends Error {}
class FiberRestart { to: any; constructor(to: any) { this.to = to; } }

// Native one-shot SHA-256 in Node (ARMv8/x86 hardware SHA via OpenSSL) or standalone SIMD128 sha256.wasm in browsers.
let hostSha256: any = undefined;
async function initHostSha256(env: Record<string, any> = {}) {
  if (env.XNU_HOST_SHA256 === '0') return null;
  if (env.XNU_HOST_SHA256 === 'wasm') return createWasmSha256();
  if (hostSha256 !== undefined) return hostSha256;
  hostSha256 = null;
  if (typeof globalThis.process?.versions?.node === 'string' && typeof globalThis.WorkerGlobalScope === 'undefined') {
    try {
      const mod = 'node:crypto';
      const c = await import(mod);
      if (typeof c.hash === 'function') hostSha256 = (u8) => c.hash('sha256', u8, 'buffer');
      else if (typeof c.createHash === 'function') hostSha256 = (u8) => c.createHash('sha256').update(u8).digest();
    } catch {}
  }
  if (!hostSha256) hostSha256 = createWasmSha256();
  return hostSha256;
}

// The first HFS+ partition of a GPT disk (hdiutil UDRW/raw images), else the
// whole device.
export function hfsVolume(raw, name, print) {
  const hdr = new Uint8Array(512);
  raw.read(hdr, 512);
  const dv = new DataView(hdr.buffer);
  const sig = String.fromCharCode(...hdr.subarray(0, 8));
  if (sig !== 'EFI PART') {
    print(`disk: ${name}: ${Math.floor(raw.size / 2 ** 20)} MiB\n`);
    return raw;
  }
  const entLba = Number(dv.getBigUint64(72, true)), n = dv.getUint32(80, true), esz = dv.getUint32(84, true);
  const ents = new Uint8Array(n * esz);
  raw.read(ents, entLba * 512);
  // 48465300-0000-11AA-AA11-00306543ECAC, in GPT's mixed-endian byte order
  const HFS = [0x00, 0x53, 0x46, 0x48, 0x00, 0x00, 0xaa, 0x11, 0xaa, 0x11, 0x00, 0x30, 0x65, 0x43, 0xec, 0xac];
  for (let i = 0; i < n; i++) {
    const e = ents.subarray(i * esz, (i + 1) * esz);
    if (!HFS.every((b, j) => e[j] === b)) continue;
    const ev = new DataView(e.buffer, e.byteOffset, e.byteLength);
    const first = Number(ev.getBigUint64(32, true)), last = Number(ev.getBigUint64(40, true));
    const base = first * 512, size = (last - first + 1) * 512;
    print(`disk: ${name}: GPT, HFS+ partition at ${base}, ${Math.floor(size / 2 ** 20)} MiB\n`);
    return {
      size, ro: raw.ro,
      read: (u8, pos) => raw.read(u8, base + pos),
      write: (u8, pos) => raw.write(u8, base + pos),
    };
  }
  throw new Error(`${name}: GPT without an HFS+ partition`);
}

// net: a network device (unkernel's NetStack, host/net.mjs): { mac: Uint8Array(6),
// send(frame) (a frame from the guest), attach({ receiveFrame }) }. With it
// the boot loop yields to the event loop (sockets deliver there), and idle
// follows real time while there is network traffic (TCP timers must not race
// ahead of real peers); boot() then returns a Promise.
// sleep(ms): block up to ms (Atomics.wait), returning early on a wake-up (a
// key); once the console has had input the session is interactive and idle
// sleeps in real time instead of skipping the virtual clock (no busy loop).
// fb(pixels, width, height, stride): the display's scanout changed
// planes: host/planes.ts Planes, what the display shows above the scanout (the cursor)
// (port/iokit-wasm/XNUWasmDisplay.cpp): B, G, R, A bytes, rows stride bytes
// apart; a view of the kernel's memory, valid only during the call.
// events(u8, max): GUI input for the guest (keyboard, pointer): fill u8 with up
// to max 16-byte records (web/main.ts documents them), return how many
// gpu: the host GPU for the guest's Metal (host/gpu.ts createGpu): { submit(haddr, len, arena, seq) } (BigInts);
// it replays asynchronously, so the boot loop yields to the event loop as with net
export async function createKernel({ kernel, kwemu = null, kwTag = null, kernelSigs = null, ramdisk = null, disk = null, env = {} as Record<string, any>, print, input = null, net = null, sleep = null, fb = null, planes = null, events = null, gpu = null, memoryLimitMiB = 0, smp: smpOpt = null }: Record<string, any>) {
  const sha256Fn = await initHostSha256(env);
  const log = (s) => print(s + '\n');
  let mem, ex;
  let _buf = null, _u8 = null, _dv = null;
  const memU8 = () => (_buf === mem.buffer ? _u8 : (_buf = mem.buffer, _u8 = new Uint8Array(_buf), _dv = new DataView(_buf), _u8));
  const memDV = () => (_buf === mem.buffer ? _dv : (_buf = mem.buffer, _u8 = new Uint8Array(_buf), _dv = new DataView(_buf), _dv));
  const dec0 = new TextDecoder();
  // a shared kernel memory (tools/xnu-link/shared_memory.ts): browsers refuse views of it in TextDecoder and
  // getRandomValues, so those get a copy; with a memory of its own nothing is copied
  const own = (u8) => (u8.buffer instanceof ArrayBuffer ? u8 : u8.slice());
  const dec = { decode: (u8) => dec0.decode(own(u8)) };
  const cstr = (p) => {
    const u8 = memU8();
    const start = Number(p);
    let e = start;
    while (u8[e]) e++;
    return dec.decode(u8.subarray(start, e));
  };
  // system register names arrive as pointers to string literals: decode once
  const names = new Map();
  const regName = (p) => { let n = names.get(p); if (n === undefined) { n = cstr(p); names.set(p, n); } return n; };
  let fiberPending = null;
  let snapRequest = null;   // requestSnapshot(): taken at the next fiber switch
  let resumeTo = null;      // restore(): the fiber the saved kernel was about to run
  let resumeWork = false;   // restore(): the guest is to be told that time has passed (runResumeWork)
  // After a restore, once, at the kernel's first interrupt point (an unmask point or WFI), with interrupts masked, as an interrupt
  // handler would run: the kernel's xnu_wasm_resumed() queues what a wake from sleep does to the clocks (the calendar and
  // mach_continuous_time move on, mach_absolute_time goes on from where it was). Without it the guest would live in the past and its
  // processes' random generators would not reseed (host/snapshot.ts RESEED_MS): restore() refuses such a kernel.
  function runResumeWork() {
    const daif = sysregs.read('DAIF');
    resumeWork = false;
    sysregs.write('DAIFSet', 0xfn);
    try { ex.xnu_wasm_resumed(); } finally { sysregs.write('DAIF', daif); }
  }
  const blockedAt = new Map();
  let tsLineStart = true;
  if (kernel instanceof WebAssembly.Module && !kernelSigs) throw new Error('createKernel: kernelSigs is required when kernel is a precompiled WebAssembly.Module');
  let sigCodes = kernelSigs;
  let diskScratch = null;
  // XNU_SEED=n: the kernel's entropy comes from a seeded generator, so that a boot can be repeated; else from crypto (the default:
  // the guest's keys, ids and stack layouts are made of it). sfc32, seeded by splitmix32; its state is kept with a snapshot.
  if (env.XNU_SEED && !Number.isFinite(Number(env.XNU_SEED))) throw new Error(`XNU_SEED=${env.XNU_SEED}: not a number`);
  const rng = env.XNU_SEED === undefined || env.XNU_SEED === '' ? null : seededRng(Number(env.XNU_SEED));
  // several CPUs (host/smp/smp.ts; a kernel built with XNU_SMP=1): null with one
  const smp = smpOpt ? new (await import('./smp/smp.ts')).Smp({ env, ...smpOpt }, () => ex, log) : null;
  // XNU_LOOP_WATCH=1: how long this thread's event loop goes without a turn (a heartbeat every 100 ms; a gap over 1 s is
  // logged), and the guest's polls of a GPU read-back (surface_cpu op 2), which finish only in this thread's event loop
  const loopWatch = env.XNU_LOOP_WATCH ? { last: performance.now(), max: 0, long: 0, longMs: 0, polls: 0, pollsBusy: 0, yields: 0 } : null;
  if (loopWatch) {
    setInterval(() => {
      const t = performance.now(), g = t - loopWatch.last; loopWatch.last = t;
      if (g > loopWatch.max) loopWatch.max = g;
      if (g > 1000) { loopWatch.long++; loopWatch.longMs += g; if (loopWatch.long <= 30) log(`[loop] no turn of the event loop for ${g.toFixed(0)} ms (gpu busy ${!!gpu?.busy?.()}, read-back polls ${loopWatch.polls}, busy ${loopWatch.pollsBusy}, yields ${loopWatch.yields})`); }
    }, 100);
    setInterval(() => log(`[loop] ${(performance.now() / 1000).toFixed(0)} s: longest gap ${loopWatch.max.toFixed(0)} ms, gaps over 1 s ${loopWatch.long} (${(loopWatch.longMs / 1000).toFixed(1)} s), read-back polls ${loopWatch.polls} (busy ${loopWatch.pollsBusy}), yields ${loopWatch.yields}${smp?.rpc ? `; rpc ${smp.rpc.report() || 'none'}` : ''}${gpu?.rpc ? `; gpu calls ${gpu.rpc.report() || 'none'}` : ''}`), 30000);
  }
  const now24MHz = smp ? smp.now24MHz : () => performance.now() * 24000;
  let lastNet = -1e9;
  const netRx = [];
  if (net) net.attach?.({ receiveFrame: (f) => {
    netRx.push(f); lastNet = performance.now();
    if (env.XNU_NET_TRACE) log(`[net] guest <- ${f.length} bytes: ${[...f.subarray(0, 42)].map((b) => b.toString(16).padStart(2, '0')).join('')}`);
  } });
  let interactive = false;
  const realtime = () => interactive || (net && performance.now() - lastNet < Number(env.XNU_NET_REALTIME_MS ?? 3000));
  // idle accounting (printed at exit with XNU_KW_STATS): real-time sleeps (interactive or network) and their total
  const idleT = { sleeps: 0, sleptMs: 0, t0: performance.now() };
  const sleepAcct = sleep && ((ms) => { const t = performance.now(); const r = sleep(ms); idleT.sleeps++; idleT.sleptMs += performance.now() - t; return r; });
  const sysregs = makeSysregs({ now24MHz, trace: !!env.XNU_TRACE_SYSREG, log, realtime, sleep: sleepAcct, ...(smp?.sysregOptions ?? {}) });
  const calls = [];
  const stats: Record<string, any> = { idleSpins: 0, switches: 0, wfes: 0 };
  const view = (p, n) => new Uint8Array(mem.buffer, Number(p), Number(n));
  const host = {
    unimplemented(namePtr) {
      const name = cstr(namePtr);
      calls.push(name);
      throw new Unimplemented(name);
    },
    halt(reason) {
      throw new GuestHalt(reason === 0 ? 'guest shut down' : reason === 1 ? 'guest restarted' : `guest halted (reason ${reason})`);
    },
    trap(code, fatal) {
      throw new Error(`XNU trap 0x${code.toString(16)}${fatal ? ' (fatal)' : ''}`);
    },
    rsr64(regPtr) { return sysregs.read(regName(regPtr)); },
    // returns 1 when the write leaves an unmasked interrupt pending: the
    // caller (port/raw/wasm_sysreg.c) then takes it (wasm_intr.c)
    wsr64(regPtr, v) { sysregs.write(regName(regPtr), v); return sysregs.pending() ? 1 : 0; },
    intr_pending() { if (resumeWork) runResumeWork(); return sysregs.pending(); },
    user_budget_check() { return resumeWork ? -1n : sysregs.userBudgetCheck(); },
    ramdisk_size() { return BigInt(ramdisk ? ramdisk.length : 0); },
    ramdisk_read(dst, off, len) {
      view(dst, len).set(ramdisk.subarray(Number(off), Number(off) + Number(len)));
    },
    disk_size() { return BigInt(disk ? disk.size : 0); },
    disk_readonly() { return disk && disk.ro ? 1 : 0; },
    disk_read(dst, off, len) {
      if (!disk || off + len > BigInt(disk.size)) return 1;
      const b = view(dst, len);
      return disk.read(b, Number(off)) === b.length ? 0 : 1;
    },
    disk_write(src, off, len) {
      if (!disk || disk.ro || off + len > BigInt(disk.size)) return 1;
      const b = view(src, len);
      return disk.write(b, Number(off)) === b.length ? 0 : 1;
    },
    // Scatter-gather UPL paging I/O (port/bsd-wasm/wasm_disk.c): one host disk call for up to 1 MiB of scattered pages.
    disk_readv(iovPtr, count, off, total) {
      const n = Number(total);
      if (!disk || count < 0 || n < 0 || off < 0n || total < 0n || off + total > BigInt(disk.size)) return 1;
      const dv = memDV(), u8 = memU8(), base = Number(iovPtr);
      let sum = 0;
      for (let i = 0; i < count; i++) {
        const len = Number(dv.getBigUint64(base + i * 16 + 8, true));
        if (len < 0) return 1;
        sum += len;
      }
      if (sum !== n) return 1;
      if (!diskScratch || diskScratch.length < n) diskScratch = new Uint8Array(Math.max(n, 262144));
      const tmp = diskScratch.subarray(0, n);
      if (disk.read(tmp, Number(off)) !== n) return 1;
      let at = 0;
      for (let i = 0; i < count; i++) {
        const addr = Number(dv.getBigUint64(base + i * 16, true));
        const len = Number(dv.getBigUint64(base + i * 16 + 8, true));
        u8.set(tmp.subarray(at, at + len), addr);
        at += len;
      }
      return at === n ? 0 : 1;
    },
    disk_writev(iovPtr, count, off, total) {
      const n = Number(total);
      if (!disk || disk.ro || count < 0 || n < 0 || off < 0n || total < 0n || off + total > BigInt(disk.size)) return 1;
      if (!diskScratch || diskScratch.length < n) diskScratch = new Uint8Array(Math.max(n, 262144));
      const tmp = diskScratch.subarray(0, n);
      const dv = memDV(), u8 = memU8(), base = Number(iovPtr);
      let at = 0;
      for (let i = 0; i < count; i++) {
        const addr = Number(dv.getBigUint64(base + i * 16, true));
        const len = Number(dv.getBigUint64(base + i * 16 + 8, true));
        if (len < 0 || at + len > n) return 1;
        tmp.set(u8.subarray(addr, addr + len), at);
        at += len;
      }
      if (at !== n) return 1;
      return disk.write(tmp, Number(off)) === n ? 0 : 1;
    },
    irq_set(level) { sysregs.setIrq(level); return sysregs.pending() ? 1 : 0; },
    console_write(buf, len) {
      let t = dec.decode(view(buf, len));
      // XNU_TS=1: stamp each console line with host milliseconds (timing guests);
      // output arrives in pieces (often a character), so line starts carry over
      if (env.XNU_TS) {
        let o = '';
        for (const ch of t) {
          if (tsLineStart && ch !== '\n') o += `[${performance.now().toFixed(0)} ms] `;
          o += ch;
          tsLineStart = ch === '\n';
        }
        t = o;
      }
      print(t);
    },
    abstime() { return sysregs.counter(); },  // 24 MHz
    // the real-time clock (port/iokit-wasm XNUWasmPlatform::getUTCTimeOfDay); XNU_UTC_NS pins it (reproducible boots)
    utc_ns() { return env.XNU_UTC_NS ? BigInt(env.XNU_UTC_NS) : BigInt(Date.now()) * 1000000n; },
    // the display (port/iokit-wasm/XNUWasmDisplay.cpp): a new frame in the scanout
    fb_present(p, w, h, stride) { if (fb) fb(view(p, h * stride), w, h, stride); },
    // a swap's surface (host address, size, bytes per row, pixel format): 1 when the host GPU shows it from its own
    // texture (the guest's Metal rendered it: host/gpu.ts present), 0 for the scanout copy and fb_present above
    fb_present_surface(p, w, h, bpr, fmt) { return gpu?.present?.(Number(p), w, h, bpr, fmt) ? 1 : 0; },
    // a plane above the scanout (layers 1-3 of a swap: the cursor) is another, elsewhere or off: host/planes.ts
    fb_layer(d, p) { planes?.set((n) => view(d, n), (n) => view(p, n)); },
    // CPU access to an IOSurface (lock: op 0 start making memory current -> 1 while a read-back runs, op 2 still
    // running?; write unlock: op 1 memory is newer than the GPU's copy): host/gpu.ts surfaceCpu
    surface_cpu(p, len, op) {
      const r = gpu?.surfaceCpu?.(Number(p), Number(len), op) ? 1 : 0;
      if (loopWatch && op === 2) { loopWatch.polls++; if (r) loopWatch.pollsBusy++; }
      return r;
    },
    // GUI input (port/hid-wasm/XNUWasmHIDDevice.cpp, polled every 8 ms): up to max 16-byte
    // event records into guest memory at p; events(u8, max) -> count (web/main.ts's format)
    input_events(p, max) { return events ? events(view(p, Number(max) * 16), Number(max)) : 0; },
    // the host GPU (port/iokit-wasm/XNUWasmGPU.cpp, gpu/metal2webgpu): a batch of Metal commands in guest memory
    gpu_present() { return gpu ? 1 : 0; },
    gpu_submit(h, len, arena, seq) { gpu?.submit(h, len, arena, seq); },
    console_read() {
      const c = input ? input() : -1;
      if (c >= 0 && env.XNU_INTERACTIVE !== '0') interactive = true;
      return c;
    },
    // the host network (port/bsd-wasm/wasm_net.c)
    net_mac(p) { if (!net) return 0; view(p, 6).set(net.mac ?? [0x52, 0x54, 0, 0x12, 0x34, 0x56]); return 1; },
    net_send(p, len) {
      lastNet = performance.now();
      const f = view(p, len).slice();
      if (env.XNU_NET_TRACE) log(`[net] guest -> ${f.length} bytes: ${[...f.subarray(0, 42)].map((b) => b.toString(16).padStart(2, '0')).join('')}`);
      net.send(f);
    },
    net_recv(p, max) {
      const f = netRx.shift();
      if (!f) return 0n;
      if (f.length > Number(max)) return 0n;
      view(p, f.length).set(f);
      return BigInt(f.length);
    },
    fiber_switch(from, to) {
      if (ex.asyncify_get_state() === 2) { ex.asyncify_stop_rewind(); return; }   // resumed
      // XNU_DEBUG_BLOCKS=regex: remember where each fiber last blocked; at the end,
      // print the wasm stacks that match (e.g. posix_spawn) to see where threads wait
      if (env.XNU_DEBUG_BLOCKS) blockedAt.set(from, String(new Error().stack));
      memDV().setBigUint64(Number(from) + 16, ex.__stack_pointer.value, true);
      fiberPending = to;
      ex.asyncify_start_unwind(from);
    },
    fiber_restart(to) { throw new FiberRestart(to); },
    // Signature class of the function behind a C function pointer (a table index).
    fn_sig(idx) {
      sigCodes ??= funcSigCodes(kernel);
      const f = ex.__indirect_function_table.get(Number(idx));
      if (!f) return 0;
      return sigCodes[Number(f.name)] ?? 0;
    },
    // entropy: crypto's (65,536 bytes a call at most), or with XNU_SEED a seeded generator. It was a 32-bit generator
    // multiplied in doubles until 2026-12-01: a loop of 419 bytes after 15,177, so equal uuids (NECP's trees), flow ids and keys
    random_bytes(buf, len) {
      const out = view(buf, len);
      if (rng) { rng.fill(out); return; }
      for (let at = 0; at < out.length; at += 65536) {
        const part = out.subarray(at, Math.min(out.length, at + 65536)), r = own(part);
        crypto.getRandomValues(r);
        if (r !== part) part.set(r);
      }
    },
    // Native one-shot SHA-256 for code-signature page validation (port/osfmk-wasm/wasm_crypto.c): node:crypto in Node, SIMD128 sha256.wasm in browsers.
    sha256(dataPtr, len, outPtr) {
      if (!sha256Fn) return 0;
      const d = sha256Fn(view(dataPtr, len));
      memU8().set(d, Number(outPtr));
      return 1;
    },
    user_set_root(root) { if (env.XNU_TRACE_MMU) log(`[mmu] root 0x${root.toString(16)}`); },
    user_tlb_flush(root, s, e) { if (env.XNU_TRACE_MMU) log(`[mmu] flush 0x${root.toString(16)} [0x${s.toString(16)}, 0x${e.toString(16)})`); },
    tlbi(opPtr, operand) { if (env.XNU_TRACE_TLBI) log(`[tlbi] ${cstr(opPtr)} 0x${BigInt.asUintN(64, operand).toString(16)}`); },
    backtrace() {
      const frames = String(new Error().stack).split('\n').slice(2)
        .filter((l) => l.includes('wasm-function') || l.includes('wasm://'))
        .map((l) => l.trim().replace(/^at xnu\.wasm\.| \(wasm:.*$/g, ''));
      log('  wasm backtrace: ' + frames.slice(0, 40).join(' < '));
    },
    // WFE/WFI: wait for an interrupt (skip the clock to the timer: virtual time)
    wfe() {
      if (resumeWork) runResumeWork();
      if (!sysregs.idle()) stats.idleSpins++;
      if (env.XNU_DEBUG_WFE && ++stats.wfes % 5e6 === 0) {
        log(`[wfe] ${stats.wfes} calls, pending ${sysregs.pending()}, ${sysregs.debug()}`);
        if (stats.wfes === 2e7) log(String(new Error().stack).split('\n').slice(1, 30).join('\n'));
      }
      return sysregs.pending() ? 1 : 0;
    },
  };
  if (smp) smp.hook(host, { sysregs, realtime, GuestHalt });
  let kw = null, aot = null;
  const KW_FNS = ['kw_cpu_init', 'kw_run', 'kw_set_pgd', 'kw_set_pgd_gen', 'kw_bank_gen', 'kw_set_shared_region', 'kw_flush_tlb_all', 'kw_flush_tlb_range', 'kw_flush_tlb_range_gen', 'kw_flush_tlb_data', 'kw_flush_tlb_range_keep', 'kw_flush_tlb_range_pgd', 'kw_flush_tlb_data_pgd', 'kw_flush_tlb_range_keep_pgd',
    'kw_clear_reservation', 'kw_abi_version', 'kw_set_pac_keys', 'kw_set_tpidrro', 'kw_set_counter', 'kw_set_isa', 'kw_isa_supported', 'kw_code_changed', 'kw_shared_code_changed'];
  const kwImports = Object.fromEntries(KW_FNS.map((n) => [n, (...a) => {
    if (!kw) throw new Error(`kwemu not loaded (${n})`);
    const fn = kw.exports[n];
    if (fn) return fn(...a);
    if (n === 'kw_flush_tlb_data' || n === 'kw_flush_tlb_range_keep') return kw.exports.kw_flush_tlb_range(...a);
    if (n === 'kw_flush_tlb_range_pgd' || n === 'kw_flush_tlb_data_pgd' || n === 'kw_flush_tlb_range_keep_pgd') {
      return kw.exports.kw_flush_tlb_range(a[0], a[2], a[3]);
    }
    throw new Error(`kwemu does not export ${n}`);
  }]));
  // after each kw_run: background compile's turn (host/aot.ts: snapshots out, finished modules in); ensureCpu handles snapshot resume
  { const run0 = kwImports.kw_run; kwImports.kw_run = (...a) => { if (aot) aot.ensureCpu(a[0]); const r = run0(...a); if (aot) aot.afterRun(); return r; }; }
  // XNU_KW_STATS: every 2 s, between two kw_run calls (a safe point), this CPU's kwemu counters go out on BroadcastChannel 'kwstats'
  let kwRunMs = 0, kwRunN = 0;
  if (env.XNU_KW_STATS) { const run0 = kwImports.kw_run; let next = 0; kwImports.kw_run = (...a) => { const t0 = performance.now(); const r = run0(...a); const t = performance.now(); kwRunMs += t - t0; kwRunN++; if (t >= next) { next = t + 2000; try { kwDumpNow(t); } catch (e) { next = Infinity; log(`[kwstats] cpu ${smp?.cpu ?? 0}: ${e.stack || e}`); } } return r; }; }
  // XNU_SMP_M=1 (measurement M, docs/smp-plan-2.md; nothing is wrapped without it): a [m] line every XNU_STATS_MS and at the end,
  // totals since the start: user/other: ms in kw_run and between two kw_run (kernel, host, idle); evs: kw_run calls; flush: user TLB flush
  // calls; run[n]: samples (at a kw_run, at most one per 10 ms) with n runnable threads (the kernel's sched_run_buckets, the running one
  // counted); odd: samples whose buckets do not add up; moves (a kernel from tools/xnu-perf/move-counters.ts, else 0): pmap remove, enter,
  // kernel unmap, page moves, protect, page protect, clear refmod, then page moves with user mappings and those mappings
  const mm: Record<string, any> | null = env.XNU_SMP_M ? { user: 0, other: 0, evs: 0, flush: 0, odd: 0, run: new Array(64).fill(0), out: 0, next: 0, u: null } : null;
  if (mm) {
    const run0 = kwImports.kw_run, flush0 = kwImports.kw_flush_tlb_range, flushGen0 = kwImports.kw_flush_tlb_range_gen;
    kwImports.kw_run = (...a) => {
      const t0 = performance.now();
      if (mm.out) mm.other += t0 - mm.out;
      if (t0 >= mm.next) {
        mm.next = t0 + 10;
        if (mm.u?.buffer !== mem.buffer) mm.u = new Uint32Array(mem.buffer, Number(ex.sched_run_buckets.value), 7);
        const w = mm.u;
        if (w[0] + w[1] + w[2] + w[3] + w[4] + w[5] !== w[6]) mm.odd++;
        mm.run[Math.min(63, w[6])]++;
      }
      const k = run0(...a);
      mm.out = performance.now(); mm.user += mm.out - t0; mm.evs++;
      return k;
    };
    kwImports.kw_flush_tlb_range = (...a) => { mm.flush++; return flush0(...a); };
    kwImports.kw_flush_tlb_range_gen = (...a) => { mm.flush++; return flushGen0(...a); };
    mm.line = () => {
      const c = [...new BigUint64Array(mem.buffer, Number(ex.xnu_wasm_emu_area.value) + (1 << 20) - 16384, 12)].map(Number);
      log('[m] ' + JSON.stringify({ t: Math.round(performance.now()), user: Math.round(mm.user), other: Math.round(mm.other), evs: mm.evs, flush: mm.flush, switches: stats.switches,
        moves: [...c.slice(0, 7), c[10], c[11]], odd: mm.odd, run: mm.run.slice(0, mm.run.findLastIndex((x) => x) + 1) }));
    };
  }
  if (smp) smp.timeRuns(kwImports, env);
  // Compile primary kernel, primary kwemu, and secondary-CPU modules concurrently.
  const [kernelMod, kwMod] = await Promise.all([
    kernel instanceof WebAssembly.Module ? kernel : WebAssembly.compile(kernel),
    kwemu ? (kwemu instanceof WebAssembly.Module ? kwemu : WebAssembly.compile(kwemu)) : null,
    smp?.precompile?.(),
  ]);
  ({ exports: ex } = await WebAssembly.instantiate(kernelMod, { xnu_host: host, kwemu: kwImports, ...(smp?.imports ?? {}) }));
  mem = ex.memory;
  smp?.attach(mem);
  // a 32-bit memory (the memory64-lowered kernel) takes page counts as Numbers: grow(0n) throws
  let mem32 = false;
  try { mem.grow(0n); } catch { mem32 = true; }
  // PSTATE.DAIF lives in the kernel's memory (port/raw/wasm_sysreg.c)
  if (ex.xnu_wasm_daif) {
    const at = Number(ex.xnu_wasm_daif.value);
    let view = null;
    const cell = () => (view && view.buffer === mem.buffer ? view : (view = new BigUint64Array(mem.buffer, at, 1)));
    sysregs.bindDaif(() => cell()[0], (v) => { cell()[0] = BigInt.asUintN(64, v); });
  }
  // kwemu's JIT tier (unkernel include/kw_emu.h, "Optional JIT tier"): it hands
  // us a wasm module for a hot block; we instantiate it over the kernel's memory
  // and kwemu's table and put its f into the slot kwemu chose (keeping what was
  // there for kw_host_jit_free). XNU_JIT=0 turns it off.
  const jitSaved = new Map();
  const jitProbe = (() => {
    const ok = (f) => { try { return f(); } catch { return false; } };
    const fmaBody = (t, op) => { const sp = t === 0x7c ? 0x14 : 0x13, ln = t === 0x7c ? 0x21 : 0x1f; const b = [0, 0x20, 0, 0xfd, sp, 0x20, 1, 0xfd, sp, 0x20, 2, 0xfd, sp, 0xfd, op, 2, 0xfd, ln, 0, 0x0b]; return [b.length, ...b]; };
    const FMA = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 15, 2, 0x60, 3, 0x7c, 0x7c, 0x7c, 1, 0x7c, 0x60, 3, 0x7d, 0x7d, 0x7d, 1, 0x7d,
      3, 5, 4, 0, 0, 1, 1, 7, 17, 4, 1, 97, 0, 0, 1, 98, 0, 1, 1, 99, 0, 2, 1, 100, 0, 3, 10, 85, 4, ...fmaBody(0x7c, 0x87), ...fmaBody(0x7c, 0x88), ...fmaBody(0x7d, 0x85), ...fmaBody(0x7d, 0x86)]);
    let m: Record<string, boolean> = {};
    return {
      simd: () => (m.simd ??= ok(() => WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11])))),
      tail: () => (m.tail ??= ok(() => WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 10, 6, 1, 4, 0, 18, 0, 11])))),
      fma: () => (m.fma ??= ok(() => {
        const { a, b, c, d } = new WebAssembly.Instance(new WebAssembly.Module(FMA)).exports as any;
        const x = 1 + 2 ** -27, y = 1 + 2 ** -26, fx = 1 + 2 ** -12, fy = 1 + 2 ** -11;
        return a(x, x, -y) === 2 ** -54 && b(x, x, y) === -(2 ** -54) && c(fx, fx, -fy) === 2 ** -24 && d(fx, fx, fy) === -(2 ** -24);
      })),
    };
  })();
  let kwTable = null;
  const jitIdx = (slot) => (typeof kwTable.length === 'bigint' ? BigInt(slot) : Number(slot));
  stats.jitCompiles = 0; stats.jitBytes = 0; stats.jitFailures = 0; stats.jitMs = 0;
  const jitImports = {
    // bit 3 (cap_shared): the blocks import a shared memory and poll the interrupt word with an atomic load
    // bit 1 (cap_mem32): a memory64-lowered kernel (tools/xnu-link/lower32.sh): the blocks import a 32-bit memory and table
    // bit 5 simd, 6 fused relaxed madd (probe), 7 tail calls, 9 chaining between modules (kwemu patches 0025+ upstream 07f198b: needs 4 and 7);
    // XNU_JIT_SIMD=0, XNU_JIT_FMA=0, XNU_JIT_TAIL=0, XNU_JIT_CHAIN=0 turn them off
    kw_host_jit_caps: () => {
      if (env.XNU_JIT === '0' || !kwTable) return 0;
      const simd = env.XNU_JIT_SIMD !== '0' && jitProbe.simd(), tail = env.XNU_JIT_TAIL !== '0' && jitProbe.tail();
      const fma = simd && env.XNU_JIT_FMA !== '0' && jitProbe.fma();
      return 1 | (mem32 ? 2 : 0) | (mem.buffer instanceof ArrayBuffer ? 0 : 8) | 16 | (simd ? 32 : 0) | (fma ? 64 : 0) | (tail ? 128 : 0) | (tail && env.XNU_JIT_CHAIN !== '0' ? 512 : 0);
    },
    kw_host_jit_compile(ptr, len, slot, flags) {
      const t0 = performance.now();
      stats.jitBuf = ptr;   // XNU_KW_STATS: finds kwemu's cpu (kw_debug_cpu_of_jit_buf)
      try {
        const bytes = new Uint8Array(mem.buffer, Number(ptr), Number(len)).slice();
        const inst = jitInstall(slot, bytes);
        jitModules.set(slot, bytes);   // snapshots keep them (capture)
        if (flags & 1) (inst.exports.f as any)(0n, 0n, 0n, 0n);   // returns 0 at once: makes V8 compile it now
        stats.jitCompiles++; stats.jitBytes += Number(len);
        return 0;
      } catch (e) {
        if (stats.jitFailures++ < 5) log(`[jit] compile failed (slot ${slot}, ${Number(len)} bytes): ${e.message}`);
        return -1;
      } finally { stats.jitMs += performance.now() - t0; }
    },
    kw_host_jit_free(slot) {
      jitModules.delete(slot);
      if (!jitSaved.has(slot)) return;
      kwTable.set(jitIdx(slot), jitSaved.get(slot));
      jitSaved.delete(slot);
    },
  };
  const jitModules = new Map();   // slot -> module bytes (installed now)
  // the compile Worker of host/aot.ts: a browser Worker, or a Node worker_threads one behind the same small interface
  const aotWorker = () => {
    const url = new URL('./aot-worker.ts', import.meta.url);
    if (typeof globalThis.Worker === 'function' && typeof globalThis.process?.versions?.node !== 'string') return new Worker(url, { type: 'module' });
    const w = { onmessage: null, postMessage: (m, t) => nw.postMessage(m, t), terminate: () => nw.terminate() };
    let nw = null;
    import('node:worker_threads').then(({ Worker: NW }) => { nw = new NW(url); nw.unref(); nw.on('message', (data) => w.onmessage?.({ data })); for (const [m, t] of q) nw.postMessage(m, t); q.length = 0; });
    const q = []; w.postMessage = (m, t) => (nw ? nw.postMessage(m, t) : q.push([m, t]));
    return w;
  };
  function jitInstall(slot, bytes) {
    const inst = new WebAssembly.Instance(new WebAssembly.Module(bytes), { env: { memory: mem, table: kwTable } });
    const i = jitIdx(slot);
    if (!jitSaved.has(slot)) jitSaved.set(slot, kwTable.get(i));
    kwTable.set(i, inst.exports.f);
    return inst;
  }
  let resolvedKwTag = kwTag;
  if (!resolvedKwTag && kwemu && !(kwemu instanceof WebAssembly.Module)) {
    const b = kwemu instanceof Uint8Array ? kwemu : ArrayBuffer.isView(kwemu) ? new Uint8Array(kwemu.buffer, kwemu.byteOffset, kwemu.byteLength) : new Uint8Array(kwemu);
    let h = 2166136261 >>> 0;
    for (let i = 0; i < b.length; i++) h = Math.imul(h ^ b[i], 16777619) >>> 0;
    resolvedKwTag = h.toString(16);
  }
  if (kwMod) {
    // whole-function compile in the background (host/aot.ts), when this kwemu has it (-Dkwemu-aot)
    if (WebAssembly.Module.imports(kwMod).some((i) => i.name === 'kw_host_aot_want')) {
      const { createAot } = await import('./aot.ts');
      aot = createAot({ env, log, kwemuMod: kwMod, kwemuBytes: kwemu instanceof WebAssembly.Module ? null : kwemu, kwTag: resolvedKwTag, caps: () => jitImports.kw_host_jit_caps(), worker: aotWorker, smp });
      Object.assign(jitImports, aot.imports);
    }
    kw = await WebAssembly.instantiate(kwMod, { env: { memory: mem }, unkernel: jitImports }); // a Module gives the Instance
    if (WebAssembly.Module.imports(kernelMod).some((i) => i.module === 'kwemu' && i.name === 'kw_code_changed') && typeof kw.exports.kw_code_changed !== 'function') {
      throw new Error('kwemu.wasm does not export kw_code_changed (rebuild kwemu with validation-epoch patches)');
    }
    kwTable = kw.exports.__indirect_function_table ?? null;
    aot?.attach(kw, mem, kwTable);
    smp?.kwemu(kw);
    log(`kwemu: ABI ${kw.exports.kw_abi_version()}${kwTable && env.XNU_JIT !== '0' ? ', JIT tier on' : ''}`);
  }
  // XNU_BOOTARGS: appended to the kernel's built-in boot-args
  // (port/osfmk-wasm/wasm_init.c xnu_wasm_boot_args), e.g. wasm_user_trace=1
  // XNU_BOOTARGS_DROP=tok[,tok]: remove built-in ones (e.g. -v: launchd then keeps its log off the console)
  if (env.XNU_BOOTARGS_DROP && ex.xnu_wasm_boot_args) {
    const at = Number(ex.xnu_wasm_boot_args.value), u8b = new Uint8Array(mem.buffer);
    let e = at; while (u8b[e]) e++;
    const drop = new Set(env.XNU_BOOTARGS_DROP.split(','));
    const kept = dec.decode(u8b.subarray(at, e)).split(' ').filter((t) => t && !drop.has(t)).join(' ');
    u8b.fill(0, at, e); u8b.set(new TextEncoder().encode(kept), at);
  }
  if (env.XNU_BOOTARGS && ex.xnu_wasm_boot_args) {
    const at = Number(ex.xnu_wasm_boot_args.value), u8b = new Uint8Array(mem.buffer);
    let e = at; while (u8b[e]) e++;
    const add = new TextEncoder().encode(' ' + env.XNU_BOOTARGS + '\0');
    if (e - at + add.length > 1024) throw new Error('XNU_BOOTARGS too long');
    u8b.set(add, e);
  }
  // XNU_DRAM_MIB: the machine's RAM (default 1024; multi-user macOS runs ~70
  // daemons and pages into the compressor at 512)
  // The kernel's VA top (mach/arm/vm_param.h XNU_WASM_KVA_GIB): linear memory grows that far at boot, and DRAM plus
  // the kernel map's fixed claims (zones, compressor, IOKit, ~3 GiB at 8 GiB, ~2 GiB at 4) must fit below it.
  // memoryLimitMiB: how far this browser lets memory grow (web/compat.ts probeMemoryMiB), 0 = unknown.
  const kvaTopMiB = ex.vm_max_kernel_address ? Number((new DataView(mem.buffer).getBigUint64(Number(ex.vm_max_kernel_address.value), true) + 1n) >> 20n) : 0;
  if (memoryLimitMiB && kvaTopMiB > memoryLimitMiB) {
    throw new Error(`this kernel's memory reaches ${kvaTopMiB} MiB, but WebAssembly memory grows only to ${memoryLimitMiB} MiB in this browser (use a kernel built with XNU_WASM_KVA_GIB=4: ?w32=1)`);
  }
  let dramMiB = Number(env.XNU_DRAM_MIB || 1024);
  const dramMax = kvaTopMiB ? kvaTopMiB / 2 : Infinity;   // (wasm_init.c clamps to the same)
  if (dramMiB > dramMax) { log(`XNU_DRAM_MIB ${dramMiB} is more than this kernel's ${kvaTopMiB} MiB of address space can hold beside its own memory: using ${dramMax}`); dramMiB = dramMax; }
  // 4 GiB layout with more than 1 GiB of RAM (patches/xnu/0047): the compressor's pool gets at most 512 MiB of kernel
  // VA (vm_compression_limit, in pages; the built-in boot-arg is rewritten: the first occurrence of a boot-arg wins).
  // XNU_COMPRESSOR_PAGES overrides it in any layout.
  const poolPages = env.XNU_COMPRESSOR_PAGES || (kvaTopMiB && kvaTopMiB <= 4096 && dramMiB > 1024 ? '32768' : null);
  if (poolPages && ex.xnu_wasm_boot_args) {
    const at = Number(ex.xnu_wasm_boot_args.value), u8b = new Uint8Array(mem.buffer);
    let e = at; while (u8b[e]) e++;
    const line = dec.decode(u8b.subarray(at, e)).replace(/vm_compression_limit=\d+/, `vm_compression_limit=${poolPages}`);
    u8b.fill(0, at, e); u8b.set(new TextEncoder().encode(line), at);
  }
  if (ex.xnu_wasm_dram_size instanceof WebAssembly.Global) {
    const at = Number(ex.xnu_wasm_dram_size.value);
    new DataView(mem.buffer).setBigUint64(at, BigInt(dramMiB) << 20n, true);
  }
  // XNU_POKE=sym=value[,sym=value...]: set 32-bit kernel globals before boot
  // (debug knobs without a boot-arg, e.g. shared_region_trace_level=4)
  for (const kv of (env.XNU_POKE || '').split(',').filter(Boolean)) {
    const [sym, val] = kv.split('=');
    if (!(ex[sym] instanceof WebAssembly.Global)) throw new Error(`XNU_POKE: no exported global ${sym}`);
    new DataView(mem.buffer).setInt32(Number(ex[sym].value), Number(val), true);
  }
  log(`instantiated: ${Object.keys(ex).length} exports, memory ${(mem.buffer.byteLength / 2 ** 20).toFixed(1)} MiB`);

  const tryCall = (label, f) => {
    try { const r = f(); log(`${label} -> ${r}`); return r; }
    catch (e) {
      log(`${label} -> ${e instanceof Unimplemented ? 'stub: ' + e.message : e.message}`);
      if (env.XNU_STACK || !(e instanceof Unimplemented)) log(String(e.stack).split('\n').slice(1, 14).join('\n'));
      return null;
    }
  };

  // A few self-contained kernel routines (libkern, osfmk printf)
  function selfTest() {
    // scratch space: grow memory by one page (memory64: page counts are BigInts)
    let page;
    try { page = mem.grow(1n); } catch { page = mem.grow(1); }
    const scratch = BigInt(page) * 65536n;
    const put = (off, s) => { const b = new TextEncoder().encode(s + '\0'); new Uint8Array(mem.buffer).set(b, Number(scratch + BigInt(off))); return scratch + BigInt(off); };
    if (ex.crc32) tryCall('crc32(0, "hello", 5)', () => '0x' + (ex.crc32(0, put(0, 'hello'), 5n) >>> 0).toString(16));
    if (ex.strtol) tryCall('strtol("-12345", NULL, 10)', () => ex.strtol(put(64, '-12345'), 0n, 10));
    if (ex.OSKextParseVersionString) tryCall('OSKextParseVersionString("25.1.3b2")', () => ex.OSKextParseVersionString(put(128, '25.1.3b2')));
    if (ex.snprintf) tryCall('snprintf(buf, 64, "Darwin Kernel %s", "25.0.0")', () => {
      // wasm C varargs: a pointer to an in-memory argument area (8-byte slots on wasm64)
      const fmt = put(256, 'Darwin Kernel %s'), arg = put(320, '25.0.0'), va = scratch + 512n, buf = scratch + 1024n;
      new DataView(mem.buffer).setBigUint64(Number(va), arg, true);
      const n = ex.snprintf(buf, 64n, fmt, va);
      return `${n}, "${cstr(buf)}"`;
    });
    if (ex.version) tryCall('version[]', () => cstr(ex.version.value ?? ex.version));
  }

  // Kernel threads as fibers (port/osfmk-wasm/wasm_cswitch.c). struct wasm_fiber:
  //   0 as_cur, 8 as_end (Asyncify save area), 16 sp, 24 state, 28 mode
  // fiber_switch(from, to): unwind the current wasm stack into `from` (Asyncify),
  // then run `to`: rewind its saved stack, or start it fresh in
  // xnu_wasm_fiber_entry(). fiber_restart(to): abandon the current stack (throw
  // through it) and run `to`.
  // a macrotask (sockets, WebSockets, messages run in between)
  const macrotask = typeof setImmediate === 'function' ? () => new Promise((r) => setImmediate(r))
    : (() => { const ch = new MessageChannel(); const q = []; ch.port1.onmessage = () => q.shift()?.(); return () => new Promise((r) => { q.push(r); ch.port2.postMessage(0); }); })();
  // prepare fiber `to` to run next: rewind its saved stack, or start it fresh (zero allocations per switch)
  function prepareFiber(to) {
    const v = memDV(), n = Number(to);
    ex.__stack_pointer.value = v.getBigUint64(n + 16, true);
    const state = v.getUint32(n + 24, true);
    if (env.XNU_TRACE_FIBERS) log(`[fiber] -> 0x${to.toString(16)} ${state === 1 ? 'rewind' : 'fresh'} sp 0x${ex.__stack_pointer.value.toString(16)}`);
    if (state === 1) ex.asyncify_start_rewind(to);
  }

  // Snapshots (tools/xnu-node/snapshot.ts stores them). Between two fiber
  // switches every kernel thread's wasm stack is saved in linear memory
  // (Asyncify), kwemu is not running (its state is in linear memory too, its
  // stack pointer back at its start) and Asyncify's globals are idle: linear
  // memory, the fiber to run next and the host's own state (system registers
  // and the clock, the entropy seed) are the whole machine. Not kept: the
  // network stack's connections (a restore starts a new one). kwemu's JIT
  // modules are kept as bytes and instantiated again into the same slots.
  // Refused (nothing is captured): with several CPUs, and whatever the host GPU cannot read back (host/gpustate.ts).
  // With the host GPU the guest stands still while its work is drained (read-backs and done_seq reach guest memory) and its objects are
  // saved, then memory is captured (captureGpu).
  async function captureGpu(to) {
    await gpu.idle();
    const saved = await gpu.save();
    return saved.refused ? saved : { ...capture(to, true), gpu: saved };
  }
  // unstarted: the machine was just restored and has not run (tests: it is frozen again and compared); several CPUs need not be stopped then
  function capture(to, drained = false, unstarted = false) {
    if (gpu && !drained) return { refused: 'the host GPU is not drained' };
    if (smp && smp.ncpus > 1 && !unstarted && (smp.cpu !== 0 || !smp.stopped)) return { refused: 'several CPUs: not all stopped' };
    if (ex.asyncify_get_state() !== 0) return { refused: 'a fiber switch is not finished' };
    return {
      meta: { version: 2, utcNs: String(host.utc_ns()), to: to.toString(), memBytes: mem.buffer.byteLength, sysregs: sysregs.save(), rng: rng && [...rng.state], interactive,
        switches: stats.switches,
        // several CPUs: each further CPU's fiber and registers, and the count the file is for
        ...(smp ? { smp: { ncpus: smp.ncpus, cpus: smp.stopped ?? [null] } } : {}) },
      memory: new Uint8Array(mem.buffer),
      jit: [...jitModules],
      planes: planes?.save() ?? null,
    };
  }
  // before boot(): writeMemory(u8) (may return a Promise, then so does restore) fills the fresh instance's memory (grown to
  // the saved size, zeroed); jit: the saved [slot, module bytes] pairs, put back
  // in their slots (kwemu's block cache in memory still names them), else
  // kw_host_reset drops every compiled block
  function restore(meta, writeMemory, jit = null) {
    if (meta.version !== 2) throw new Error(`snapshot version ${meta.version}`);
    if (!ex.xnu_wasm_resumed && !env.XNU_SNAPSHOT_NOCLOCK) throw new Error('this kernel has no xnu_wasm_resumed (XNU_SNAPSHOT_NOCLOCK=1, tests: its clock and random numbers repeat)');
    const have = mem.buffer.byteLength;
    if (meta.memBytes > have) {
      const pages = (meta.memBytes - have) / 65536;
      try { mem.grow(BigInt(pages)); } catch { mem.grow(pages); }
    }
    const u8 = new Uint8Array(mem.buffer);
    u8.fill(0, 0, have);
    const rest = () => {
      sysregs.load(meta.sysregs);
      if (rng && meta.rng) rng.state.set(meta.rng);
      interactive = env.XNU_INTERACTIVE === '0' ? false : meta.interactive;   // XNU_INTERACTIVE=0: virtual time while idle
      resumeTo = BigInt(meta.to); resumeWork = !!ex.xnu_wasm_resumed && !env.XNU_SNAPSHOT_NOCLOCK;
      if (smp) {
        if (meta.smp?.ncpus !== smp.ncpus) throw new Error(`the snapshot is of ${meta.smp?.ncpus ?? 1} CPUs, this machine has ${smp.ncpus}`);
        ex.xnu_smp_attach(0);   // (xnu_wasm_smp_init() did it in the boot that was saved)
        smp.stageResume(meta.smp.cpus, sysregs.skewTicks());
      }
      if (jit && kwTable) {
        for (const [slot, bytes] of jit) { jitInstall(slot, bytes); jitModules.set(slot, bytes); }
      } else if (kw && ex.xnu_wasm_kw_cpu_for_host) {
        const cpu = ex.xnu_wasm_kw_cpu_for_host();
        if (cpu) kw.exports.kw_host_reset(cpu);
      }
    };
    // writeMemory may return a Promise (the page's codec is asynchronous): restore() then returns one too
    const written = writeMemory(u8);
    return written && typeof written.then === 'function' ? written.then(rest) : rest();
  }
  function requestSnapshot(cb) { snapRequest = cb; snapRetryAt = 0; smp?.requestStop(); }
  // several CPUs: CPU 0, at a fiber switch, takes the snapshot (cb) once the others have stopped, or tries again a little later: another
  // CPU may be waiting for an answer from CPU 0 (a TLB or timer cross call) and so cannot reach its stopping point while CPU 0 waits for it
  let snapRetryAt = 0, snapTries = 0;
  function snapshotNow() { return snapRequest && performance.now() >= snapRetryAt; }
  function smpStop() {   // -> true: stopped (and resumeWorld() to follow), false: not now
    if (!smp || smp.ncpus < 2) return true;
    if (snapTries++) smp.requestStop();
    try { smp.stopWorld(snapTries > 20 ? 120000 : 1500); snapTries = 0; return true; } catch (e) {
      if (snapTries > 20 || !/did not stop/.test(e.message)) throw e;
      smp.resumeWorld(); snapRetryAt = performance.now() + 100 * snapTries;
      return false;
    }
  }
  // a further CPU at a fiber switch while a snapshot is taken: it waits there (its registers go in the snapshot)
  const smpPark = (to) => smp.park(to, () => ({ sysregs: sysregs.save() }));
  // a resumed machine: CPU 0 starts the others, which take their saved states (host/smp/smp.ts)
  function smpResumeBegin() {
    if (!smp) return;
    if (smp.cpu === 0) { if (resumeTo !== null) smp.startResumed(); return; }
    const st = smp.takeResume();
    if (!st) return;
    sysregs.load(st.sysregs, st.skew);
    const c = ex.xnu_wasm_kw_cpu_for_host?.();
    if (c) kw?.exports.kw_host_reset(c);
    resumeTo = BigInt(st.to);
    if (env.XNU_TRACE_SNAP) log(`[snap] cpu ${smp.cpu} resumes at fiber 0x${st.to}: ${sysregs.debug()}; area deadline ${smp.area.i64[(CPU0 + smp.cpu * CPU_SIZE + C.deadline) / 8]}`);
    ex.xnu_smp_lock();
  }

  // XNU_STATS_MS=N: a line every N ms with what the last interval cost (Node): CPU of the process and of
  // this thread (the guest's), kwemu modules compiled and the time that took here, thread switches and,
  // with a -Dkwemu-stats kwemu, instructions interpreted and compiled. Nothing is read or written when unset.
  const statEvery = Number(env.XNU_STATS_MS || 0);
  let statNext = statEvery ? performance.now() + statEvery : 0, statLast = null;
  function statLine() {
    mm?.line();
    if (smp && !smp.cpu) log(`[smpstat] ${smp.shares()}`);
    const t = performance.now(), P = globalThis.process, sec = (u) => (u ? (u.user + u.system) / 1e6 : 0);
    const c = { t, cpu: sec(P?.cpuUsage?.()), thr: sec(P?.threadCpuUsage?.()), n: stats.jitCompiles, ms: stats.jitMs, sw: stats.switches, kw: kwCounts() };
    const l = statLast ?? { t: idleT.t0, cpu: 0, thr: 0, n: 0, ms: 0, sw: 0, kw: null }, d = (c.t - l.t) / 1000, per = (x) => (100 * x / d).toFixed(0);
    log(`[stat] ${(t / 1000).toFixed(0)} s: process ${per(c.cpu - l.cpu)} % CPU, guest thread ${per(c.thr - l.thr)} %, compiled ${c.n - l.n} modules in ${(c.ms - l.ms).toFixed(0)} ms, ` +
      `switches ${c.sw - l.sw}` + (c.kw ? `, Minsn interpreted ${((c.kw[0] - (l.kw?.[0] ?? 0)) / 1e6).toFixed(0)} compiled ${((c.kw[1] - (l.kw?.[1] ?? 0)) / 1e6).toFixed(0)}` : ''));
    statLast = c; statNext = t + statEvery;
  }
  // [interpreted, compiled] so far (a stats kwemu), copied into the free end of kwemu's area
  function kwCounts() {
    const f = kw?.exports.kw_debug_stats, cpuOf = kw?.exports.kw_debug_cpu_of_jit_buf, area = ex.xnu_wasm_emu_area;
    if (!f || !cpuOf || stats.jitBuf === undefined || !area) return null;
    const n = 11 + 192 + 2 + 192 + 40 + 64 + 3 * 256, at = Number(area.value) + (1 << 20) - n * 8;
    f(cpuOf(stats.jitBuf), typeof stats.jitBuf === 'bigint' ? BigInt(at) : at);
    const w = new BigUint64Array(mem.buffer, at, n), v = (i) => Number(w[i]);
    return [v(397) + v(398) + v(399) + v(400) + v(6), v(203)];
  }
  async function fiberLoopAsync() { return fiberLoop(true); }
  function fiberLoop(yielding = false) {
    if (yielding) return fiberLoopYielding();
    smpResumeBegin();
    let curFiber = resumeTo;
    resumeTo = null;
    const limit = Number(env.XNU_TIMEOUT ?? 120) * 1000, t0 = performance.now();   // XNU_TIMEOUT=0: no limit
    for (;;) {
      smp?.check();
      if (statEvery && performance.now() >= statNext) statLine();
      if (limit && performance.now() - t0 > limit) return `stopped after ${limit / 1000} s (XNU_TIMEOUT), ${stats.switches} switches`;
      let to = null;
      try {
        if (curFiber !== null) { prepareFiber(curFiber); ex.xnu_wasm_fiber_entry(curFiber); }
        else if (smp?.cpu) smp.secondaryStart();
        else ex.xnu_wasm_start();
        if (ex.asyncify_get_state() !== 1) return `kernel returned to the host after ${stats.switches} switches`;
        ex.asyncify_stop_unwind();
        to = fiberPending; fiberPending = null;
      } catch (e) {
        if (e instanceof GuestHalt) return e.message;
        if (!(e instanceof FiberRestart)) throw e;
        to = e.to;
      }
      stats.switches++;
      if (smp?.cpu && smp.stopWanted()) smpPark(to);
      if (snapshotNow() && smpStop()) { const cb = snapRequest; snapRequest = null; try { cb(capture(to)); } finally { smp?.resumeWorld(); } }
      curFiber = to;
    }
  }

  async function fiberLoopYielding() {
    smpResumeBegin();
    let curFiber = resumeTo;
    resumeTo = null;
    const limit = Number(env.XNU_TIMEOUT ?? 120) * 1000, t0 = performance.now();   // XNU_TIMEOUT=0: no limit
    let lastYield = performance.now();
    for (;;) {
      // every ~8 ms; at once while the host GPU waits on a readback (mapAsync completes in the event loop)
      // (a further CPU, which yields only for host/aot.ts's modules to arrive: every 40 ms, with the kernel lock dropped as CPU 0's yieldBegin does)
      const yieldMs = (smp?.cpu || (!net && !gpu && env.XNU_YIELD !== '1')) ? 40 : 8;
      if (performance.now() - lastYield > yieldMs || gpu?.busy?.()) {
        if (smp?.cpu) {
          const held = Atomics.load(smp.area.i32, 0) === 1 + smp.cpu;
          if (held) ex.xnu_smp_unlock();
          await macrotask();
          if (held) ex.xnu_smp_lock();
        } else { smp?.yieldBegin(); await macrotask(); smp?.yieldEnd(); }
        lastYield = performance.now(); if (loopWatch) loopWatch.yields++;
      }
      smp?.check();
      if (statEvery && performance.now() >= statNext) statLine();
      if (limit && performance.now() - t0 > limit) return `stopped after ${limit / 1000} s (XNU_TIMEOUT), ${stats.switches} switches`;
      let to = null;
      try {
        if (curFiber !== null) { prepareFiber(curFiber); ex.xnu_wasm_fiber_entry(curFiber); }
        else if (smp?.cpu) smp.secondaryStart();
        else ex.xnu_wasm_start();
        if (ex.asyncify_get_state() !== 1) return `kernel returned to the host after ${stats.switches} switches`;
        ex.asyncify_stop_unwind();
        to = fiberPending; fiberPending = null;
      } catch (e) {
        if (e instanceof GuestHalt) return e.message;
        if (!(e instanceof FiberRestart)) throw e;
        to = e.to;
      }
      stats.switches++;
      if (smp?.cpu && smp.stopWanted()) smpPark(to);
      if (snapshotNow() && smpStop()) { const cb = snapRequest; snapRequest = null; try { await cb(gpu ? await captureGpu(to) : capture(to)); } finally { smp?.resumeWorld(); } }
      curFiber = to;
    }
  }


  function boot() {
    if (smp && !smp.cpu) {   // the other CPUs' Workers come up first (nested Workers in Chrome need CPU 0's event loop to turn until READY)
      if (!smp.started) return smp.startOthers(true).then(() => { aot?.attachSmp?.(); return boot(); });
    }
    // (CPUs 1..: a GPU channel needs no yields; a kwemu with whole-function compile on does: its modules arrive as messages, host/aot.ts)
    if ((net || gpu || env.XNU_YIELD === '1' || aot?.on) && (!smp?.cpu || aot?.on) && ex.asyncify_start_unwind && ex.xnu_wasm_fiber_entry) {
      return fiberLoopAsync().then((r) => { log(`xnu_wasm_start() [fibers] -> ${r}`); return done(r); },
        (e) => { log(`xnu_wasm_start() [fibers] -> ${e.message}`); log(String(e.stack).split('\n').slice(1, 14).join('\n')); return done(null); });
    }
    let r;
    if (ex.asyncify_start_unwind && ex.xnu_wasm_fiber_entry) r = tryCall('xnu_wasm_start() [fibers]', fiberLoop);
    else if (ex.xnu_wasm_start) r = tryCall('xnu_wasm_start()', () => ex.xnu_wasm_start());
    else if (ex.kernel_bootstrap) r = tryCall('kernel_bootstrap()', () => ex.kernel_bootstrap());
    return done(r);
  }
  // XNU_KW_STATS=1 with a kwemu built -Dkwemu-stats=true (KWEMU_O for boot-iter.sh): where user
  // time went: instructions interpreted (decoded-op tier) vs compiled, blocks decoded, page walks, and
  // why instructions ran outside compiled code (unkernel src/a64/tier.zig Ax). At exit only: the
  // counters are copied into the last 16 KiB of memory (guest RAM, no longer needed by then).
  function kwStats() {
    const f = kw?.exports.kw_debug_stats, cpuOf = kw?.exports.kw_debug_cpu_of_jit_buf;
    if (!f || !cpuOf || stats.jitBuf === undefined) { log('[kwemu] no stats (kwemu built without -Dkwemu-stats, or no JIT compile yet)'); return; }
    const n = 11 + 192 + 2 + 192 + 40 + 64 + 3 * 256, at = mem.buffer.byteLength - 16384;
    const big = typeof stats.jitBuf === 'bigint';
    f(cpuOf(stats.jitBuf), big ? BigInt(at) : at);
    const w = new BigUint64Array(mem.buffer, at, n), v = (i) => Number(w[i]);
    // interpreted: the per-reason counts (Ax 0..3) and the single steps. Not block_insns (v(5)): that counts the
    // first pass of every block entered, compiled ones too. icount (kw_cpu + 32) is kwemu's own retired total.
    const interp = v(397) + v(398) + v(399) + v(400) + v(6), jit = v(203), all = interp + jit;
    const icount = Number(new BigUint64Array(mem.buffer, Number(cpuOf(stats.jitBuf)) + 32, 1)[0]);
    log(`[kwemu] insns ${all} (interpreted ${interp} = ${(100 * interp / all).toFixed(1)} %, compiled ${jit}), icount ${icount}, blocks run ${v(4)}, ` +
      `decoded ${v(2)}, cache resets ${v(3)}, single steps ${v(6)}, page walks r/w/x ${v(7)}/${v(8)}/${v(9)}, hand-backs ${v(204)}`);
    const ax = [];
    for (let i = 0; i < 40; i++) if (v(397 + i)) ax.push(`${i}:${v(397 + i)}`);
    log(`[kwemu] outside compiled code by reason (tier.zig Ax index:insns): ${ax.join(' ')}`);
    if (env.XNU_KW_STATS === 'words') {   // every nonzero counter word (kwemu.Stats layout), for scripts
      const words = [];
      for (let i = 0; i < n; i++) if (v(i)) words.push(`${i}:${v(i)}`);
      log(`[kwwords] ${words.join(' ')}`);
    }
  }
  let kwBc = null;
  function kwDumpNow(t) {
    const f = kw?.exports.kw_debug_stats, cpuOf = kw?.exports.kw_debug_cpu_of_jit_buf, area = ex.xnu_wasm_emu_area;
    if (!f || !cpuOf || stats.jitBuf === undefined || !area) return;
    const n = 11 + 192 + 2 + 192 + 40 + 64 + 3 * 256 + 24, at = Number(area.value) + (1 << 20) - n * 8, big = typeof stats.jitBuf === 'bigint';
    f(cpuOf(stats.jitBuf), big ? BigInt(at) : at);
    const w = new BigUint64Array(mem.buffer, at, n), words = {};
    for (let i = 0; i < n; i++) if (w[i]) words[i] = Number(w[i]);
    (kwBc ??= new BroadcastChannel('kwstats')).postMessage({ cpu: smp?.cpu ?? 0, t, n, words, jit: { n: stats.jitCompiles, ms: stats.jitMs, bytes: stats.jitBytes, runMs: kwRunMs, runN: kwRunN } });
  }
  let reported = false;
  function report() {   // XNU_KW_STATS: once (run.mjs also calls it when --input ends the process)
    mm?.line();
    if (!env.XNU_KW_STATS || reported) return;
    reported = true;
    const wall = performance.now() - idleT.t0;
    const cpu = globalThis.process?.cpuUsage?.();   // the host process's CPU time: steadier than wall time on a busy machine
    if (smp && !smp.cpu) smp.report();
    if (cpu) log(`[host] CPU user ${(cpu.user / 1e6).toFixed(1)} s, system ${(cpu.system / 1e6).toFixed(1)} s`);
    log(`[idle] ${(wall / 1000).toFixed(1)} s: slept in real time ${(idleT.sleptMs / 1000).toFixed(1)} s (${(100 * idleT.sleptMs / wall).toFixed(1)} %, ${idleT.sleeps} sleeps), ` +
      `virtual-time skips ${(sysregs.skipped() / 24e6).toFixed(1)} s, idle spins ${stats.idleSpins}`);
    kwStats();
  }
  function done(r) {
    if (smp && !smp.cpu) smp.stop();
    if (env.XNU_DEBUG_BLOCKS) {
      const re = new RegExp(env.XNU_DEBUG_BLOCKS);
      for (const [f, st] of blockedAt) {
        if (!re.test(st)) continue;
        const frames = st.split('\n').filter((l) => l.includes('wasm-function')).map((l) => l.trim().replace(/^at xnu\.wasm\.| \(wasm:.*$/g, ''));
        log(`[blocked] fiber 0x${f.toString(16)}: ${frames.slice(0, 30).join(' < ')}`);
      }
    }
    if (calls.length) log(`machine-layer stubs hit: ${[...new Set(calls)].join(', ')}`);
    report();
    if (stats.jitCompiles || stats.jitFailures) log(`[jit] ${stats.jitCompiles} blocks compiled (${(stats.jitBytes / 1024).toFixed(0)} KiB, ${stats.jitMs.toFixed(0)} ms), ${stats.jitFailures} failed`);
    return r;
  }

  return { smp, exports: ex, memory: mem, stats, calls, report, selfTest, boot, requestSnapshot, capture, restore, kvaTopMiB, dramMiB, mem32 };
}

// sfc32 (Doty-Humphrey), 128 bits of state, seeded by splitmix32; fill(u8) writes its 32-bit outputs little-endian
export function seededRng(seed) {
  const state = new Uint32Array(4);
  let z = seed >>> 0;
  for (let i = 0; i < 4; i++) {
    z = (z + 0x9e3779b9) | 0;
    let t = z ^ (z >>> 16); t = Math.imul(t, 0x21f0aaad); t = t ^ (t >>> 15); t = Math.imul(t, 0x735a2d97);
    state[i] = (t ^ (t >>> 15)) >>> 0;
  }
  const next = () => {
    let [a, b, c, d] = state;
    const t = (a + b | 0) + d | 0;
    d = d + 1 | 0; a = b ^ b >>> 9; b = c + (c << 3) | 0; c = (c << 21 | c >>> 11) + t | 0;
    state[0] = a; state[1] = b; state[2] = c; state[3] = d;
    return t >>> 0;
  };
  for (let i = 0; i < 12; i++) next();
  return { state, next, fill(u8) { let w = 0; for (let i = 0; i < u8.length; i++) { if (i % 4 === 0) w = next(); u8[i] = w >>> (8 * (i % 4)); } } };
}
