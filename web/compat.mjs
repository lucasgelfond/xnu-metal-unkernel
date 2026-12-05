// What this browser can do, checked before a boot (the page and the Worker
// both import this). The kernel needs:
//   - wasm memory64 + table64 (xnu.wasm's memory and kwemu's table are 64-bit),
//     SIMD (kwemu's JIT emits v128 blocks; XNU_JIT_SIMD=0 turns that off), bulk memory;
//   - a module Worker with synchronous APIs: Atomics.wait (idle sleeps, the
//     keyboard), FileSystemSyncAccessHandle (OPFS disks) or FileReaderSync (?direct=1);
//   - linear memory growable to the guest's RAM (XNU_DRAM_MIB) plus the kernel image;
//   - cross-origin isolation (SharedArrayBuffer rings for keyboard and pointer input);
//   - optionally WebGPU (?gpu=1: the guest's Metal on the host GPU; else the
//     in-guest CPU renderer draws everything).
// probePage() runs on the page, plan() picks the kernel build (w64, or w32
// where memory64 is missing), probeWorker() runs inside the Worker, pickDram()
// chooses the guest's RAM. tests/browser/compat-matrix.mjs prints all of it per browser.

const MAGIC = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
const mod = (...sections) => new Uint8Array([...MAGIC, ...sections.flat()]);
// a memory64 memory, min 1 page, no maximum (xnu.wasm declares exactly this shape)
export const MEM64 = mod([0x05, 0x03, 0x01, 0x04, 0x01]);
// a 64-bit funcref table, min 1 (kwemu.wasm's table: flags 5 = has max + i64)
const TABLE64 = mod([0x04, 0x05, 0x01, 0x70, 0x05, 0x01, 0x01]);
// a function returning a v128 (i32x4.splat of 0)
const SIMD = mod([0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b], [0x03, 0x02, 0x01, 0x00],
  [0x0a, 0x08, 0x01, 0x06, 0x00, 0x41, 0x00, 0xfd, 0x11, 0x0b]);
// memory.fill in a function (bulk memory)
const BULK = mod([0x01, 0x04, 0x01, 0x60, 0x00, 0x00], [0x03, 0x02, 0x01, 0x00], [0x05, 0x03, 0x01, 0x00, 0x01],
  [0x0a, 0x0d, 0x01, 0x0b, 0x00, 0x41, 0x00, 0x41, 0x00, 0x41, 0x00, 0xfc, 0x0b, 0x00, 0x0b]);

const valid = (b) => { try { return typeof WebAssembly === 'object' && WebAssembly.validate(b); } catch { return false; } };

export function probeWasm() {
  return {
    wasm: typeof WebAssembly === 'object',
    memory64: valid(MEM64),
    table64: valid(TABLE64),
    simd: valid(SIMD),
    bulkMemory: valid(BULK),
  };
}

export function probePage() {
  const g = globalThis;
  return {
    ...probeWasm(),
    crossOriginIsolated: !!g.crossOriginIsolated,
    sharedArrayBuffer: typeof g.SharedArrayBuffer === 'function',
    moduleWorker: typeof g.Worker === 'function',
    offscreenCanvas: typeof g.HTMLCanvasElement === 'function' && !!g.HTMLCanvasElement.prototype.transferControlToOffscreen,
    webgpu: !!g.navigator?.gpu,
    opfs: !!g.navigator?.storage?.getDirectory,
    deviceMemoryGiB: g.navigator?.deviceMemory ?? null,   // Chromium only (rounded, capped at 8)
    cores: g.navigator?.hardwareConcurrency ?? null,
    userAgent: g.navigator?.userAgent ?? '',
  };
}

// How far a memory64 memory grows here, in MiB (stops at limitMiB). Growing
// reserves address space; engines commit pages only when touched, so the
// probe costs no RAM. Each step doubles, then the last gap is bisected to 64 MiB.
export function probeMemoryMiB(limitMiB = 8192) {
  if (!valid(MEM64)) return 0;
  let mem;
  try { mem = new WebAssembly.Instance(new WebAssembly.Module(mod([0x05, 0x03, 0x01, 0x04, 0x01], [0x07, 0x07, 0x01, 0x03, 0x6d, 0x65, 0x6d, 0x02, 0x00]))).exports.mem; }
  catch { return 0; }
  const PAGES_PER_MIB = 16;
  const grow = (pages) => { try { mem.grow(BigInt(pages)); return true; } catch { try { mem.grow(pages); return true; } catch { return false; } } };
  let have = 1, step = 64 * PAGES_PER_MIB;
  // doubling
  while (have / PAGES_PER_MIB < limitMiB) {
    const want = Math.min(step, limitMiB * PAGES_PER_MIB - have);
    if (!grow(want)) break;
    have += want; step *= 2;
  }
  // bisect the failed step down to 64 MiB
  step = Math.floor(step / 2);
  while (step >= 64 * PAGES_PER_MIB && have / PAGES_PER_MIB < limitMiB) {
    if (grow(step)) have += step; else step = Math.floor(step / 2);
  }
  return Math.floor(have / PAGES_PER_MIB);
}

// memory: also find how far a memory64 grows (probeMemoryMiB); off by default:
// in WebKit growing toward 8 GiB takes ~10 s and its reservation lingers
// (later boots in the same process were killed). The kernel itself reports a
// failed growth (host/kernel.mjs memoryLimitMiB, XNU's "cannot grow linear memory").
export async function probeWorker({ memory = false } = {}) {
  const g = globalThis;
  const r = {
    ...probeWasm(),
    atomicsWait: false,
    fileReaderSync: typeof g.FileReaderSync === 'function',
    opfsSync: false,
    webgpuAdapter: null,
    // 8 GiB at most: WebKit kills the page (no exception) growing a memory64 toward 16 GiB
    memoryMiB: memory ? probeMemoryMiB(8192) : null,
  };
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 1, 0); r.atomicsWait = true; } catch {}
  try {
    const dir = await navigator.storage.getDirectory();
    const fh = await dir.getFileHandle('.xnu-probe', { create: true });
    if (fh.createSyncAccessHandle) { const h = await fh.createSyncAccessHandle(); h.close(); r.opfsSync = true; }
    await dir.removeEntry('.xnu-probe').catch(() => {});
  } catch {}
  try {
    const a = g.navigator?.gpu && await g.navigator.gpu.requestAdapter();
    r.webgpuAdapter = a ? (a.info?.vendor || a.info?.architecture || 'yes') : false;
  } catch { r.webgpuAdapter = false; }
  return r;
}

// Is a desktop asked for? Only ?gpu=1 today; a Full boot of a disk that carries the desktop too, once such disks exist
export const desktopBoot = (q) => q.get('gpu') === '1';

// Can this browser draw the desktop? In a Worker, where the guest's GPU runs (host/gpu.mjs): a hardware adapter that
// gives a device that is not already lost. WebGPU only: a software adapter (SwiftShader) does not count.
export async function probeGpu() {
  const gpu = globalThis.navigator?.gpu;
  if (!gpu) return { state: 'no-api' };
  let step = 'requestAdapter';
  try {
    const a = await gpu.requestAdapter();
    if (!a) return { state: 'no-adapter' };
    const info = { vendor: a.info?.vendor, architecture: a.info?.architecture };
    if (a.info?.isFallbackAdapter ?? a.isFallbackAdapter) return { state: 'software', ...info };
    step = 'requestDevice';
    const d = await a.requestDevice();
    const lost = await Promise.race([d.lost, new Promise((r) => setTimeout(r, 50))]);   // a lost adapter gives a lost device
    if (lost) return { state: 'lost', detail: lost.message || lost.reason || '', ...info };
    d.destroy();
    return { state: 'ok', ...info };
  } catch (e) { return { state: 'error', detail: `${step}: ${e?.message || e}` }; }
}

// Why there is no desktop, and what to do about it; null when there can be one. r: probeGpu()'s answer (or { error })
export function gpuBlocker(r) {
  if (r?.state === 'ok') return null;
  const what = {
    'no-api': 'this browser has no WebGPU',
    'no-adapter': 'WebGPU found no graphics adapter here',
    software: 'WebGPU has only a software adapter here, which is not used',
    lost: `the graphics adapter was lost${r?.detail ? ` (${r.detail})` : ''}`,
  }[r?.state] ?? `WebGPU could not be started (${r?.detail || r?.error || 'no answer'})`;
  return `No desktop: ${what}. ${GPU_HELP}`;
}
const GPU_HELP = 'Use Chrome with hardware (graphics) acceleration turned on in its settings, restart it, and see what chrome://gpu says about WebGPU. '
  + 'Shell and Full boot to a text console work without it: remove ?gpu=1 from the address';
// the same, once the guest is running
export const gpuLostNotice = (why) => `The graphics device was lost${why ? ` (${why})` : ''}: the desktop can't draw any more. Reload the page. ${GPU_HELP}`;

// Which kernel build the page loads, from probePage() and the query:
//   w64: build/xnu.wasm + kwemu.wasm (memory64, the 8 GiB VA layout). Where memory64 works: for ?gpu=1, for a Full
//        boot of a disk and for more than 2 GiB of guest RAM. The desktop work runs on it, and the 32-bit kernel
//        cannot open the host GPU (gpu32Notice).
//   w32: build/xnu32.wasm + kwemu32.wasm (tools/xnu-link/lower32.sh: binaryen's --memory64-lowering of a kernel with
//        a 4 GiB VA top, up to 2 GiB of RAM): everything else (Shell, guests), small devices, and browsers without
//        memory64. In Chrome the two run at the same speed (docs/any-host.md).
// ?w32=1 / ?w32=0 pick one; ?kernel=/?kwemu= any module by URL.
// The boot mode is the Worker's to act on (fullBoot below): fallback carries the memory64 URLs, used when the site
// has no xnu32.wasm or, with fallback.full, when the boot is a Full one.
const small = (p) => !!p.deviceMemoryGiB && p.deviceMemoryGiB <= 2;
const has64 = (p) => !!p.memory64 && !!p.table64;
// How many CPUs the guest gets when the address has no ?cpus=. Only a desktop boot (?gpu=1) takes more than one: several CPUs
// open an app in 15-30 s instead of ~235 s. And only where the browser can run the several-CPU kernel (memory64, shared memory
// from the page's isolation headers) and the machine has the cores for the CPU Workers beside the kernel's others:
// 4 CPUs on 8 or more logical cores, 2 on 4 or more, else 1. ?cpus=N overrides all of this.
export function defaultCpus(q, p) {
  if (q.get('gpu') !== '1') return 1;
  if (q.get('kernel') || q.get('kwemu')) return 1;
  if (!has64(p) || !p.crossOriginIsolated || !p.sharedArrayBuffer) return 1;
  const cores = p.cores || 0;
  return cores >= 8 ? 4 : cores >= 4 ? 2 : 1;
}
export function plan(q, env, p) {
  const bigRam = Number(env.XNU_DRAM_MIB || 0) > 2048;
  const want64 = has64(p) && (bigRam || (q.get('gpu') === '1' && !small(p)));
  // ?cpus=N, N >= 2: the kernel built for several CPUs (build/shared/, the server's --smp-build): memory64 only.
  // ?cpus=1 is the one-CPU kernel (the only one with machine snapshots), unless ?kernel= names another kernel.
  const customKernel = !!(q.get('kernel') || q.get('kwemu'));
  const asked = q.has('cpus') ? Number(q.get('cpus')) || 0 : defaultCpus(q, p);
  const smp = asked >= 2 || (q.has('cpus') && asked >= 1 && customKernel);
  const w32 = !smp && (q.get('w32') === '1' || (q.get('w32') !== '0' && p.wasm && !want64));
  const custom = !!(q.get('kernel') || q.get('kwemu'));
  const out = {
    build: smp ? 'smp' : w32 ? 'w32' : 'w64',
    kernelUrl: q.get('kernel') || (smp ? 'build/shared/xnu.wasm' : w32 ? 'build/xnu32.wasm' : 'build/xnu.wasm'),
    kwemuUrl: q.get('kwemu') || (smp ? 'build/shared/kwemu.wasm' : w32 ? 'build/kwemu32.wasm' : 'build/kwemu.wasm'),
    fallback: w32 && has64(p) && !custom
      ? { build: 'w64', kernelUrl: 'build/xnu.wasm', kwemuUrl: 'build/kwemu.wasm', full: q.get('w32') !== '1' && !small(p) } : null,
    cpus: smp ? asked : 0,   // what the Worker is told: 0 = the one-CPU kernel
    env: { ...env },
    blockers: [],
  };
  if (!p.wasm) out.blockers.push('WebAssembly is off in this browser (iOS Lockdown Mode, or a policy)');
  else if (!p.bulkMemory) out.blockers.push('this browser is too old for the kernel (no WebAssembly bulk memory)');
  if (!p.moduleWorker) out.blockers.push('this browser cannot run module Workers');
  if (!p.crossOriginIsolated || !p.sharedArrayBuffer) out.blockers.push('the page is not cross-origin isolated (COOP/COEP headers missing): no SharedArrayBuffer for the keyboard and Worker sleeps');
  return out;
}

// probeWorker() in a throwaway Worker (web/compat-worker.mjs), from the page
// gpu: only probeGpu() (a desktop boot asks each time: an adapter can go away)
export function probeInWorker({ memory = false, gpu = false, timeoutMs = 15000 } = {}) {
  return new Promise((res) => {
    let w;
    try { w = new Worker(new URL(`compat-worker.mjs${gpu ? '?gpu=1' : memory ? '?memory=1' : ''}`, import.meta.url), { type: 'module' }); }
    catch (e) { res({ error: String(e) }); return; }
    const t = setTimeout(() => { w.terminate(); res({ error: 'probe timed out' }); }, timeoutMs);
    w.onmessage = (e) => { clearTimeout(t); w.terminate(); res(e.data); };
    w.onerror = (e) => { clearTimeout(t); w.terminate(); res({ error: e.message || 'probe worker failed' }); };
  });
}

// What the Worker found that blocks a boot (messages for the user)
export function workerBlockers(w, { disk = false, direct = false } = {}) {
  const out = [];
  if (!w.atomicsWait) out.push('Workers cannot block on Atomics.wait here');
  if (disk && !direct && !w.opfsSync && !w.fileReaderSync) out.push('this browser has neither synchronous OPFS access nor FileReaderSync in Workers (a private window?)');
  if (w.memoryMiB && w.memoryMiB < 1024) out.push(`WebAssembly memory grows only to ${w.memoryMiB} MiB here (the guest needs ~1 GiB)`);
  return out;
}

// Is this boot a Full one, or one that may become it ('auto': known only once the disk is open)? m: the Worker's boot message
export const fullBoot = (m) => !!(m.diskFile || m.diskName || m.diskUrl) && (m.mode === 'multi' || m.mode === 'auto');

// Does a wasm module define a 64-bit memory? (the memory section's limits flag)
export function moduleMemory64(b) {
  let p = 8;
  const leb = () => { let r = 0, s = 0, x; do { x = b[p++]; r += (x & 0x7f) * 2 ** s; s += 7; } while (x & 0x80); return r; };
  while (p < b.length) {
    const id = b[p++], size = leb(), end = p + size;
    if (id === 5) { leb(); return !!(leb() & 4); }
    p = end;
  }
  return false;
}

// The guest's RAM in MiB, from the device unless the address says: XNU_DRAM_MIB always wins. Else, by Chromium's
// deviceMemory (rounded, capped at 8 GiB, so it can't tell an 8 GiB machine from a 16 GiB one):
//   <= 2 GiB: 512;  desktop work (Full boot or ?gpu=1) on the memory64 kernel: <= 4 GiB: 2048, >= 8 GiB: 4096;
//   everything else (Shell, guests, unknown device memory): 1024.
// The desktop's 4096 is the most today's kernel holds (its 8 GiB VA top: host/kernel.mjs clamps to kvaTop/2 in any case), and
// is also capped at half of memoryMiB, how far this browser grows a memory (probeMemoryMiB, ?probe=memory), when known.
// If memory pressure (the compressor's pages) shows more RAM is needed on 16 GiB+ machines, add it here with a kernel
// of a larger VA top (XNU_WASM_KVA_GIB=16: 8 GiB of RAM).
export function pickDram(env, p, { desktop = false, memoryMiB = 0 } = {}) {
  const asked = Number(env.XNU_DRAM_MIB || 0);
  if (asked) return { mib: asked, why: 'XNU_DRAM_MIB' };
  if (small(p)) return { mib: 512, why: `device memory ${p.deviceMemoryGiB} GiB` };
  if (desktop && p.deviceMemoryGiB) {
    const want = p.deviceMemoryGiB >= 8 ? 4096 : 2048;
    const cap = memoryMiB ? Math.floor(memoryMiB / 2 / 512) * 512 : Infinity;
    const mib = Math.max(1024, Math.min(want, cap));
    return { mib, why: `desktop, device memory ${p.deviceMemoryGiB} GiB${mib < want ? `, memory limit ${memoryMiB} MiB` : ''}` };
  }
  return { mib: 1024, why: 'default' };
}

// ?gpu=1 on the 32-bit kernel: the guest's IOServiceOpen of the GPU fails there (a 64 MiB arena; in Chromium
// 0xe00002c7, 2026-11-30), so say it, and why this boot is on that kernel
export function gpu32Notice(p) {
  const why = !has64(p) ? 'this browser has no WebAssembly memory64, which the other kernel needs'
    : small(p) ? `this device reports ${p.deviceMemoryGiB} GiB of memory, so the 32-bit kernel was chosen; ?w32=0 uses the memory64 one`
    : 'remove ?w32=1 (or ?kernel=) to use the memory64 kernel';
  return `No host GPU: the guest can't open it on the 32-bit-memory kernel (${why})`;
}
