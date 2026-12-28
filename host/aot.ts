// SPDX-License-Identifier: GPL-2.0-or-later
// Whole-function compile of guest code in the background (kwemu patches/kwemu 0025, src/a64/jit/aot.zig). Off unless XNU_AOT=1
// (the page's ?aot=1); a kwemu with the code but no registry area (no kw_aot_area call) does nothing.
//
// env: XNU_AOT=1 on; XNU_AOT_THRESHOLD (16) arrivals before a place counts; XNU_AOT_MS (first snapshot after this
// much host time, 4000; the gap doubles up to XNU_AOT_MAX_MS, 60000); XNU_AOT_MIB (registry area per CPU, 128);
// XNU_AOT_CACHE=0 no persistent cache, XNU_AOT_CACHE_MIB (8) its cap, XNU_AOT_DIR (Node: where the cache lives),
// XNU_AOT_MAX_WORDS (400000) the most code in one module; XNU_AOT_MODULES=0 disable stored modules (default ON),
// XNU_AOT_MODULE_MIB (128) their cap; XNU_AOT_COALESCE_MS (1000) batch window across CPUs; XNU_AOT_MIN_GROWTH (0.25)
// minimum growth ratio before replacing a warm installed module (protects V8 TurboFan); XNU_AOT_FREEZE=1 keep stored module fixed;
// XNU_AOT_FLAGS (20) kw_aot_translate flags (F.exact_flags=4 | F.group=16).
const NODE = typeof globalThis.process?.versions?.node === 'string' && typeof globalThis.WorkerGlobalScope === 'undefined';
const SHARED_CACHE = 0x1_8000_0000n, SLIDE_MAX = 0x4000_0000n, SLIDE_STEP = 0x4000n;   // the shared region's start; the slide's range and grain

export function createAot({ env = {} as Record<string, any>, log, worker: makeWorker, kwemuMod = null, kwemuBytes = null, kwTag = null, caps, smp = null }: Record<string, any>) {
  const on = env.XNU_AOT === '1';
  const cpuNo = smp?.cpu ?? 0, ncpus = smp?.ncpus ?? 1;
  let bytesArea = 0, kw = null, mem = null, kwTable = null, aot = null, big = true, cpu0 = null, area = 0n, word = 0n, specBuf = 0n;
  let w = null, port = null, smpAttached = false, inFlight = 0, pendingQueue = [], next = 0, gap = Number(env.XNU_AOT_MS ?? 4000), seq = 0;
  let ident = null, identSent = false, identTries = 0, identAt = 0;
  const maxGap = Number(env.XNU_AOT_MAX_MS ?? 60000), threshold = Number(env.XNU_AOT_THRESHOLD ?? 16);
  let curThreshold = threshold;
  const stats = { snapshots: 0, snapMs: 0, snapU64: 0, modules: 0, functions: 0, bytes: 0, translateMs: 0, compileMs: 0, installMs: 0, failures: 0, last: '' };
  const idx = (n) => (big ? BigInt(n) : Number(n));
  const B = (n) => BigInt(n);
  const counters = () => new BigUint64Array(mem.buffer, Number(kw.exports.kw_aot_counters(cpu0)), 13);
  const tag = ncpus > 1 ? `[aot cpu${cpuNo}]` : '[aot]';

  const listen = async (p, h) => { if (NODE) p.on('message', h); else p.onmessage = (e) => h(e.data); };
  function onMsg(m) {
    if (m.t === 'module') {
      // A full (non-overlay) module supersedes everything queued; an overlay supersedes only an earlier queued overlay.
      if (!m.overlay) pendingQueue = [m];
      else if (pendingQueue.length && pendingQueue[pendingQueue.length - 1].overlay) pendingQueue[pendingQueue.length - 1] = m;
      else pendingQueue.push(m);
    }
    else if (m.t === 'raise') { if (cpu0 !== null && curThreshold < 1024) { curThreshold *= 2; kw.exports.kw_aot_config(cpu0, (curThreshold | 0x40000000 | 0x08000000) >>> 0); log(`${tag} counting places with ${curThreshold} arrivals or more`); } }
    else if (m.t === 'err') { stats.failures++; log(`${tag} translation failed: ${m.text}`); }
    else if (m.t === 'log') { if (cpuNo === 0) log(m.text); }
  }

  function startWorker() {
    if (!on || cpuNo !== 0 || w || !kw?.exports?.kw_aot_area) return;
    bytesArea = Number(env.XNU_AOT_MIB ?? 128) << 20;
    w = makeWorker();
    w.onmessage = (e) => { if (e.data.err) { stats.failures++; log(`${tag} Worker: ${e.data.err}`); } };
    w.postMessage({ init: { kwemu: kwemuMod ?? kwemuBytes, kwemuBytes, kwTag, caps: caps(), shared: !(mem.buffer instanceof ArrayBuffer), mem32: !big, env: aotEnv() } });
    const ch0 = new MessageChannel();
    w.postMessage({ attach: 0, port: ch0.port1 }, [ch0.port1]);
    port = ch0.port2; listen(port, onMsg);
  }

  function attachSmp() {
    if (!on || cpuNo !== 0 || smpAttached || !w || !smp?.pool) return;
    smpAttached = true;
    for (let c = 1; c < ncpus; c++) {
      const ch = new MessageChannel();
      w.postMessage({ attach: c, port: ch.port1 }, [ch.port1]);
      smp.pool.workers.get(c).postMessage({ type: 'aot-port', port: ch.port2 }, [ch.port2]);
    }
  }

  function setup(cpu) {
    if (!on || cpu0 !== null || !kw.exports.kw_aot_area) return;
    const bytes = Number(env.XNU_AOT_MIB ?? 128) << 20;
    bytesArea = bytes;
    let page;
    let e1 = null; try { page = mem.grow(B(bytes / 65536)); } catch (x) { e1 = x; try { page = mem.grow(bytes / 65536); } catch (e) { log(`${tag} off: memory does not grow (${e1?.message}; ${e.message}; now ${mem.buffer.byteLength / 1048576} MiB, ${bytes >> 20} MiB wanted)`); return; } }
    area = B(page) * 65536n;
    word = area + B(bytes) - 8n; // the last 64 bytes stay out of the registry: kw_aot_snapshot's *at, kw_aot_peek's buffer
    if (!kw.exports.kw_aot_area(cpu, area, B(bytes - 64))) { log(`${tag} off: registry area refused`); return; }
    kw.exports.kw_aot_config(cpu, (threshold | 0x40000000 | 0x08000000) >>> 0); // no return sites; full snapshots
    cpu0 = cpu;
    aot = big ? new WebAssembly.Table({ element: 'anyfunc', initial: 1n, address: 'i64' } as any) : new WebAssembly.Table({ element: 'anyfunc', initial: 1 });
    // where kwemu reads a module's descriptor (its snapshot buffer, free between snapshots): the address comes with a snapshot (none yet: it is 0)
    kw.exports.kw_aot_snapshot(cpu, word);
    specBuf = new BigUint64Array(mem.buffer, Number(word), 1)[0];
    next = performance.now() + gap;
    if (cpuNo === 0) {
      startWorker();
      attachSmp();
    }
    log(`${tag} on: registry ${bytes >> 20} MiB at 0x${area.toString(16)}, threshold ${threshold}, first snapshot in ${gap} ms`);
  }
  const aotEnv = () => ({
    descCap: Math.floor(Math.min(((bytesArea - 8192) >> 3) & ~7, 16 << 20) / 8) - 1024,
    XNU_AOT_CACHE: env.XNU_AOT_CACHE,
    XNU_AOT_CACHE_MIB: env.XNU_AOT_CACHE_MIB,
    XNU_AOT_DIR: env.XNU_AOT_DIR,
    XNU_AOT_MAX_WORDS: env.XNU_AOT_MAX_WORDS,
    XNU_AOT_MODULES: env.XNU_AOT_MODULES,
    XNU_AOT_MODULE_MIB: env.XNU_AOT_MODULE_MIB,
    XNU_AOT_COALESCE_MS: env.XNU_AOT_COALESCE_MS,
    XNU_AOT_MIN_GROWTH: env.XNU_AOT_MIN_GROWTH,
    XNU_AOT_FREEZE: env.XNU_AOT_FREEZE,
    XNU_AOT_FLAGS: env.XNU_AOT_FLAGS,
    XNU_AOT_OVERLAY: env.XNU_AOT_OVERLAY,
    XNU_AOT_OVERLAY_MIN: env.XNU_AOT_OVERLAY_MIN,
    XNU_AOT_WARM: env.XNU_AOT_WARM,
  });

  // The shared cache's slide and UUID: its header (magic "dyld_v1", uuid at 0x58) is at the start of its first mapping,
  // at 0x180000000 + slide, a multiple of 16 KiB below 256 MiB (slide 0 with wasm_sr_noslide=1 -> first probe hits).
  function findCache() {
    const ex = kw.exports;
    if (!ex.kw_aot_peek) return null;
    const buf = word - 56n, u8 = () => new Uint8Array(mem.buffer, Number(buf), 16); // peek's buffer: in the registry area's last 64 bytes
    for (let s = 0n; s < SLIDE_MAX; s += SLIDE_STEP) {
      if (Number(ex.kw_aot_peek(cpu0, SHARED_CACHE + s, buf, 16n)) !== 16) continue;
      const m = u8();
      if (String.fromCharCode(...m.subarray(0, 7)) !== 'dyld_v1') continue;
      if (Number(ex.kw_aot_peek(cpu0, SHARED_CACHE + s + 0x58n, buf, 16n)) !== 16) continue;
      const uuid = [...u8()].map((x) => x.toString(16).padStart(2, '0')).join('');
      if (/^0+$/.test(uuid)) continue;
      return { slide: Number(s), uuid };
    }
    return null;
  }

  let nextSlot = 1, totalFuncs = 0;
  function install(d) {
    const t0 = performance.now(), ex = kw.exports;
    const buf = specBuf;
    new BigUint64Array(mem.buffer, Number(buf), d.desc.length).set(d.desc);
    const n = d.n;
    let tbase;
    if (d.overlay && nextSlot > 1) {
      tbase = nextSlot;
    } else {
      ex.kw_aot_reset(cpu0);
      tbase = 1;
      nextSlot = 1;
      totalFuncs = 0;
    }
    const lk = ex.kw_aot_link(cpu0, B(n));
    if (!lk) { stats.failures++; log(`${tag} registry full`); return; }
    if (Number(aot.length) < tbase + n) aot.grow(idx(tbase + n - Number(aot.length)));
    const g = (v, t) => new WebAssembly.Global({ value: t }, t === 'i64' ? BigInt(v) : Number(v));
    const delta = B(d.delta ?? 0);
    const inst = new WebAssembly.Instance(d.module, { env: { memory: mem, table: kwTable, aot, base: g(delta, 'i64'), link: g(lk, 'i64'), tbase: g(tbase, big ? 'i64' : 'i32') } });
    if (!d.overlay) kwTable.set(idx(Number(counters()[4])), inst.exports.f); // kwemu's `enter` slot
    const k = Number(ex.kw_aot_register(cpu0, buf, B(tbase), lk, delta));
    nextSlot = tbase + n;
    if (!d.overlay) for (let i = nextSlot; i < Number(aot.length); i++) aot.set(idx(i), null);
    totalFuncs += k;
    stats.modules++; stats.functions = totalFuncs; stats.bytes = d.bytes; stats.translateMs += d.translateMs; stats.compileMs += d.compileMs;
    stats.installMs += performance.now() - t0;
    stats.last = `module ${d.seq}${d.overlay ? ' (overlay)' : ''}${d.cached ? ' (with kept code)' : ''}${d.stored ? ' (stored module)' : ''}: ${k} functions (${d.insns} instructions), ${(d.bytes / 2 ** 20).toFixed(1)} MiB, translated ${d.translateMs.toFixed(0)} ms + compiled ${d.compileMs.toFixed(0)} ms in the Worker, installed in ${(performance.now() - t0).toFixed(1)} ms`;
    log(`${tag} ${stats.last}`);
  }

  function send(spec, id) {
    port.postMessage({ t: 'spec', cpu: cpuNo, spec, ident: id }, [spec.buffer]);
  }

  let said = 0;
  function afterRun() {
    if (cpu0 === null) return;
    while (pendingQueue.length) install(pendingQueue.shift());
    const now = performance.now();
    if (env.XNU_AOT_REPORT_MS && now - said > Number(env.XNU_AOT_REPORT_MS)) { said = now; log(report()); }
    if (!port) return;
    // the shared cache's identity, once: with the first spec (or alone, so that the Worker can install what an earlier visit kept at once)
    if (!ident && env.XNU_AOT_CACHE !== '0' && identTries < 200 && now >= identAt && kw.exports.kw_aot_peek) {
      identTries++; identAt = now + (identTries < 10 ? 25 : 250);
      const t0 = performance.now();
      ident = findCache();
      if (ident) {
        log(`${tag} shared cache ${ident.uuid}, slide 0x${ident.slide.toString(16)} (found in ${(performance.now() - t0).toFixed(1)} ms, try ${identTries})`);
        send(new BigUint64Array(4), ident); identSent = true;
      }
    }
    if (inFlight || now < next) return;
    next = now + gap; gap = Math.min(gap * 2, maxGap);
    if (!Number(kw.exports.kw_aot_ready(cpu0)) && stats.snapshots) return;
    const t0 = performance.now();
    const n = Number(kw.exports.kw_aot_snapshot(cpu0, word)); // the spec's address goes to *word
    const specAt = new BigUint64Array(mem.buffer, Number(word), 1)[0];
    stats.snapMs += performance.now() - t0;
    if (!n) return;
    stats.snapshots++; stats.snapU64 = n;
    const spec = new BigUint64Array(mem.buffer, Number(specAt), n).slice();
    send(spec, identSent ? undefined : ident ?? undefined); identSent = identSent || !!ident;
  }

  const imports = {
    kw_host_aot_ready(cpu) { setup(cpu); },
    kw_host_aot_base: () => 1,
    kw_host_aot() { return -1; }, // kw_aot_build in the kernel: not used here
    kw_host_aot_want() {},
  };
  return {
    imports, stats, afterRun, attachSmp, on,
    ensureCpu(cpu) { if (on && cpu0 === null) setup(cpu); },
    attach(kwInstance, memory, table) {
      kw = kwInstance; mem = memory; kwTable = table;
      try { mem.grow(0n); } catch { big = false; }
      // Start CPU 0's compile Worker right away so store/module setup overlaps with kernel boot.
      if (on && cpuNo === 0) startWorker();
      // CPUs 1..: CPU 0's host sends this CPU's end of its channel to the Worker (the pool's Worker object)
      if (on && cpuNo > 0) {
        const got = (m) => { if (m?.type === 'aot-port') { port = m.port; listen(port, onMsg); } };
        if (NODE) import('node:worker_threads').then(({ parentPort }) => parentPort.on('message', got)); else globalThis.addEventListener('message', (e) => got(e.data));
      }
    },
    report,
  };
  function report() {
    if (cpu0 === null) return `${tag} off`;
    const c = counters();
    return `${tag} snapshots ${stats.snapshots} (${stats.snapMs.toFixed(0)} ms on the CPU, last ${stats.snapU64} u64), modules ${stats.modules}, ` +
      `functions ${stats.functions}; enters ${c[7]} hand-backs ${c[8]} finds ${c[10]} validates ${c[11]} instructions ${c[12]}; ${stats.last}`;
  }
}
