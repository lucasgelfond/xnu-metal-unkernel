// SPDX-License-Identifier: GPL-2.0-or-later
// The compile Worker of host/aot.ts, the hub of whole-function compile.
// Improvements over initial prototype:
//  - Computes kwVer from raw kwemuBytes even when the host passes a pre-compiled WebAssembly.Module (so stored modules actually work!).
//  - Stores the compiled shared-cache-only module alongside `${uuid}.aot` so Boot 2+ hits OPFS immediately with 0 ms translate!
//  - Coalesces multi-CPU snapshots into one rebuild and throttles replacements once a warm module is installed so V8 TurboFan keeps hot native code.
import { parse, build, merge, move, within, counts, size, exclude } from './aot-spec.ts';
import { openStore, gz, ungz } from './aot-store.ts';

const node = typeof globalThis.process?.versions?.node === 'string' && typeof globalThis.WorkerGlobalScope === 'undefined';
const port: any = node ? (await import('node:worker_threads')).parentPort : globalThis;
const post = (m: any, t?: any) => (node ? port.postMessage(m, t) : globalThis.postMessage(m, t));
let ex: any = null, mem: any = null, cpu = 0n, caps = 0, shared = false, mem32 = false, env: Record<string, any> = {}, store: any = null;
const MiB = 1n << 20n;
const CPU = 64n * MiB, SPEC = 128n * MiB, RES = 120n * MiB, WORK = 256n * MiB, WORK_LEN = 512n * MiB, OUT = 768n * MiB, OUT_LEN = 256n * MiB, TOTAL = 1024n * MiB;
const CACHE_BASE = 0x1_8000_0000, CACHE_SPAN = 0x2_0000_0000;   // the shared region (unslid): what the file keeps is inside it

const ports = new Map(), parts = new Map();
const fsm = node ? await import('node:fs') : null;
const T = (...a) => { if (fsm && process.env.XNU_AOT_TRACE) fsm.writeSync(2, `[aot-worker ${(performance.now() / 1000).toFixed(1)}] ${a.join(' ')}\n`); };
let kwVer = null;
let ident = null, persisted = null, busy = false, dirty = false, seq = 0, last = '', saved = '', savedWords = 0;
let installedWords = 0, loadedStored = false, capped = false, coalesceTimer = null;
let baseEntries = new Set(), overlayHistory = null, overlayFuncs = 0, overlaySeq = 0;
let lastBaseModule = null, lastOverlayModules = [];
let readyResolve;
const ready = new Promise((r) => { readyResolve = r; });
const stats = { saves: 0, saveBytes: 0, loadMs: 0, loaded: null };
const say = (text) => { for (const p of ports.values()) p.postMessage({ t: 'log', text }); };

// Background Liftoff warming on the Worker thread: compiles functions into V8's shared NativeModule in small
// event-loop slices so CPU 0 hits zero lazy-compile stalls, while never delaying incoming port messages.
function warmModuleAsync(module, n) {
  if (env.XNU_AOT_WARM === '0' || !n) return;
  try {
    const idx = mem32 ? 'i32' : 'i64', I = (v) => (mem32 ? Number(v) : BigInt(v));
    const sm = new WebAssembly.Memory({ initial: I(1), maximum: I(1), address: idx, shared: (caps & 8) !== 0 } as any);
    const tab = () => new WebAssembly.Table({ element: 'anyfunc', initial: I(1 + n + 2), address: idx } as any);
    const aot = tab(), g = (v, t) => new WebAssembly.Global({ value: t }, t === 'i64' ? BigInt(v) : Number(v));
    new WebAssembly.Instance(module, { env: { memory: sm, table: tab(), aot, base: g(0, 'i64'), link: g(0, 'i64'), tbase: g(1, idx) } });
    let i = 1;
    let sched;
    if (typeof setImmediate === 'function') {
      sched = setImmediate;
    } else if (typeof MessageChannel === 'function') {
      const ch = new MessageChannel();
      let nextFn = null;
      ch.port1.onmessage = () => { const f = nextFn; nextFn = null; f?.(); };
      sched = (fn) => { nextFn = fn; ch.port2.postMessage(0); };
    } else {
      sched = (fn) => setTimeout(fn, 0);
    }
    const step = () => {
      const end = Math.min(n, i + 256);
      for (; i <= end; i++) aot.get(I(i))?.(0n, 0n, 0n, 0n);
      if (i <= n) sched(step);
    };
    sched(step);
  } catch {}
}

const aotFlags = () => ((Number(env.XNU_AOT_FLAGS ?? 20)) | (1 << 30)) >>> 0;
const modulesOn = () => env.XNU_AOT_MODULES !== '0';
const maxWords = () => Number(env.XNU_AOT_MAX_WORDS ?? 420000);

async function init(m) {
  T('init');
  caps = m.caps; shared = m.shared; mem32 = m.mem32; env = m.env ?? {};
  const pages = Number(TOTAL / 65536n);
  mem = new WebAssembly.Memory({ initial: BigInt(pages), maximum: BigInt(pages), address: 'i64', shared } as any);
  const nop = () => 0;
  const mod = m.kwemu instanceof WebAssembly.Module ? m.kwemu : new WebAssembly.Module(m.kwemu);
  const inst = new WebAssembly.Instance(mod, {
    env: { memory: mem },
    unkernel: { kw_host_jit_caps: () => caps, kw_host_jit_compile: () => -1, kw_host_jit_free: nop, kw_host_aot_base: () => 1, kw_host_aot: () => -1, kw_host_aot_ready: nop, kw_host_aot_want: nop },
  });
  ex = inst.exports;
  cpu = CPU;
  ex.kw_cpu_init(cpu);
  ex.kw_set_isa(cpu, ex.kw_isa_supported() | (1n << 8n) | (1n << 9n));
  if (env.XNU_AOT_CACHE !== '0') store = await openStore(env).catch(() => null);
  const rawBytes = m.kwemuBytes ?? (m.kwemu instanceof WebAssembly.Module ? null : m.kwemu);
  if (rawBytes) kwVer = (await sha256(rawBytes)).slice(0, 16);
  else if (m.kwTag) kwVer = String(m.kwTag).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 24);
  T('init done, store', store?.kind, 'kwVer', kwVer);
  readyResolve();
}

function attach(c, p) {
  ports.set(c, p);
  const h = (m) => onPort(c, m);
  if (node) p.on('message', h); else p.onmessage = (e) => h(e.data);
  if (lastBaseModule) {
    p.postMessage(lastBaseModule);
    for (const ov of lastOverlayModules) p.postMessage(ov);
  }
}

async function onPort(c, m) {
  if (m.t !== 'spec') return;
  await ready;
  T('spec from cpu', c, m.spec.length, 'u64', m.ident ? JSON.stringify(m.ident) : '');
  let gotPersisted = false;
  try {
    const parsed = parse(m.spec);
    if (parsed.ents.length || parsed.alts.length) parts.set(c, parsed);
    if (m.ident && !ident) { ident = m.ident; await load(); gotPersisted = !!persisted; }
  } catch (e) { post({ err: `spec of cpu ${c}: ${e.message}\n${e.stack}` }); return; }
  dirty = true;
  // Immediate install on warm-cache discovery; coalesce multi-CPU snapshots otherwise so all CPUs merge into one module.
  if (gotPersisted && seq === 0) {
    if (coalesceTimer) { clearTimeout(coalesceTimer); coalesceTimer = null; }
    kick();
  } else {
    const waitMs = Number(env.XNU_AOT_COALESCE_MS ?? 1000);
    if (waitMs <= 0) kick();
    else if (!coalesceTimer) {
      coalesceTimer = setTimeout(() => { coalesceTimer = null; kick(); }, waitMs);
    }
  }
}

async function load() {
  if (!store) return;
  const t0 = performance.now();
  try {
    const gzb = await store.get(`${ident.uuid}.aot`);
    if (!gzb) { stats.loaded = 'none'; return; }
    const b = await ungz(gzb);
    if (b.length & 7) throw new Error('bad length');
    const spec = new BigUint64Array(b.buffer, b.byteOffset, b.length / 8);
    persisted = parse(spec);
    if (persisted.words.length > maxWords()) throw new Error(`${persisted.words.length} words, over XNU_AOT_MAX_WORDS`);
    saved = key(persisted);
    savedWords = persisted.words.length;
    stats.loaded = `${gzb.length} bytes, ${JSON.stringify(counts(persisted))}`;
  } catch (e) { stats.loaded = `unusable (${e.message})`; persisted = null; await store.remove(`${ident.uuid}.aot`).catch(() => {}); }
  stats.loadMs = performance.now() - t0;
  say(`[aot] cache for ${ident.uuid} (slide 0x${ident.slide.toString(16)}): ${stats.loaded}, read in ${stats.loadMs.toFixed(0)} ms`);
}

const key = (s) => { const c = counts(s); return `${c.ents}/${c.alts}/${c.runs}/${c.words}`; };

function kick() {
  if (busy) return;
  busy = true;
  (async () => {
    try { while (dirty) { dirty = false; await run(); } } catch (e) { post({ err: e.message + '\n' + e.stack }); for (const p of ports.values()) p.postMessage({ t: 'err', text: e.message }); }
    busy = false;
  })();
}

async function run() {
  const list = [];
  const slideBase = ident ? CACHE_BASE + ident.slide : 0;
  if (persisted && ident) list.push(move(persisted, slideBase));
  for (const s of parts.values()) list.push(s);
  if (!list.length) return;
  let merged = list.length === 1 ? list[0] : merge(list);
  if (!merged.ents.length && !merged.alts.length) return;
  const max = maxWords();
  if (parts.size && [...parts.values()].some((x) => x.words.length > max)) for (const p of ports.values()) p.postMessage({ t: 'raise' });
  const k = key(merged);
  if (k === last) return;

  // Protect V8 TurboFan: once a warm module is installed (or we already hit the registry cap), do not wipe & replace it
  // unless it grows substantially (or if XNU_AOT_FREEZE=1 is set on a warm stored module).
  // Instead, compile newly-discovered non-base functions (e.g. WindowServer, TextEdit, Dock, Finder) into a small
  // second overlay module appended after Module 1 without resetting Module 1's hot TurboFan code!
  const minGrowth = Number(env.XNU_AOT_MIN_GROWTH ?? 0.25);
  const frozen = env.XNU_AOT_FREEZE === '1' && loadedStored;
  const overlayOn = env.XNU_AOT_OVERLAY !== '0' && (loadedStored || installedWords >= 100000);
  if (seq > 0 && (capped || frozen || overlayOn || installedWords >= max * 0.85 || (installedWords >= 20000 && merged.words.length < installedWords * (1 + minGrowth)))) {
    last = k;
    if (ident && store) await save(merged, slideBase);
    if (overlayOn && parts.size > 0 && overlaySeq < 4) {
      await runOverlay();
    }
    return;
  }
  if (merged.words.length > max) {
    // Cap cleanly to persisted or stop growing past maxWords so we never thrash descriptor overflow.
    if (seq > 0) { capped = true; last = k; if (ident && store) await save(merged, slideBase); return; }
  }
  last = k;

  let r = null;
  const tries = [merged];
  for (let i = 0; i < tries.length; i++) {
    const cand = tries[i];
    const spec = build(cand);
    T('translate', spec.length, 'u64');
    r = await translate(spec);
    T('translated', r?.n, 'functions', 'descriptor', r?.desc.length, 'of', env.descCap);
    if (!r || r.desc.length <= (env.descCap ?? Infinity)) { merged = cand; break; }
    say(`[aot] descriptor of ${r.desc.length} u64 does not fit the registry's ${env.descCap}: ${i === 0 ? 'trying less code' : 'stopping growth'}`);
    r = null;
    capped = true;
    for (const p of ports.values()) p.postMessage({ t: 'raise' });
    if (i === 0) {
      for (const x of [persisted && ident ? move(persisted, slideBase) : null, parts.size ? merge([...parts.values()]) : null]) if (x && x.words.length < cand.words.length) tries.push(x);
      tries.sort((a, b) => (a === merged ? -1 : b === merged ? 1 : b.words.length - a.words.length));
    }
  }
  if (!r || !r.n) return;
  installedWords = merged.words.length;
  baseEntries = new Set([...merged.ents, ...merged.alts]);
  overlayHistory = null; overlayFuncs = 0; overlaySeq = 0;
  if (r.stored) loadedStored = true;
  lastBaseModule = { t: 'module', ...r, seq: ++seq, overlay: false, cached: !!persisted };
  lastOverlayModules = [];
  for (const p of ports.values()) p.postMessage(lastBaseModule);
  say(`[aot] module ${seq}: ${r.n} functions, ${(r.bytes / 2 ** 20).toFixed(1)} MiB, spec ${JSON.stringify(counts(merged))}${persisted ? ' (with the kept code)' : ''}${r.stored ? ', module from the store' : ''}`);
  if (ident && store) await save(merged, slideBase);
}

// Compile newly-discovered functions (app binaries + new shared-cache funcs not yet in Module 1 or prior overlays)
// into an append-only incremental overlay module, keeping all prior modules' hot TurboFan code and table slots untouched.
async function runOverlay() {
  const src = [...parts.values()];
  if (overlayHistory) src.push(overlayHistory);
  const live = src.length === 1 ? src[0] : merge(src);
  const ov = exclude(live, baseEntries);
  const nf = ov.ents.length + ov.alts.length;
  const minNew = Number(env.XNU_AOT_OVERLAY_MIN ?? 400);
  if (nf < minNew) return;
  if (overlayFuncs + nf > Number(env.XNU_AOT_OVERLAY_MAX ?? 16000)) return;
  if (ov.words.length > maxWords()) return;
  const spec = build(ov);
  const t0 = performance.now();
  let raw;
  try { raw = translateRaw(spec); } catch (e) { say(`[aot] overlay translate skipped: ${e.message}`); return; }
  if (!raw.n || raw.desc.length > (env.descCap ?? Infinity)) return;
  const t1 = performance.now();
  const module = await WebAssembly.compile(raw.bytes);
  await warm(module, raw.n);
  const compileMs = performance.now() - t1;
  overlayHistory = live;
  for (const pc of ov.ents) baseEntries.add(pc);
  for (const pc of ov.alts) baseEntries.add(pc);
  overlayFuncs += raw.n;
  overlaySeq++;
  const msg = { t: 'module', module, desc: raw.desc, n: raw.n, bytes: raw.bytes.length, insns: raw.insns, translateMs: t1 - t0, compileMs, stored: false, seq: ++seq, overlay: true, cached: false };
  lastOverlayModules.push(msg);
  for (const p of ports.values()) p.postMessage(msg);
  say(`[aot] overlay ${overlaySeq} (module ${seq}): +${raw.n} functions (${raw.insns} instructions, total overlay ${overlayFuncs}), ${(raw.bytes.length / 2 ** 20).toFixed(1)} MiB, translated ${(t1 - t0).toFixed(0)} ms + compiled ${compileMs.toFixed(0)} ms`);
}

// Keep the part of the merged spec inside the shared cache (as offsets from its start), AND pre-store its
// compiled wasm module at slideBase so the next boot hits OPFS immediately with 0 ms translate!
async function save(merged, slideBase) {
  const inside = within(merged, slideBase, slideBase + CACHE_SPAN);
  if (!inside.runs.length) return;
  const rel = move(inside, -slideBase);
  const k = key(rel);
  if (k === saved) return;
  // Avoid churning OPFS & CPU for tiny <5% deltas once we already have a persisted shared-cache spec.
  if (savedWords > 0 && rel.words.length < savedWords * 1.05) return;
  if (rel.words.length > maxWords()) return;
  const cap = Number(env.XNU_AOT_CACHE_MIB ?? 8) * 2 ** 20;
  if (size(rel) > cap * 4) { say(`[aot] cache not saved: ${(size(rel) / 2 ** 20).toFixed(1)} MiB of code is over the cap of ${cap / 2 ** 20} MiB (gzip ~4x)`); return; }
  const t0 = performance.now();
  const b = build(rel);
  const z = await gz(new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
  if (z.length > cap) { say(`[aot] cache not saved: ${(z.length / 2 ** 20).toFixed(1)} MiB gzip is over the cap of ${cap / 2 ** 20} MiB`); return; }

  // Store the shared-cache-only module BEFORE writing `${ident.uuid}.aot` so any saved `.aot` always has a matching `mod-*.bin` ready on next boot!
  if (modulesOn() && kwVer) {
    try {
      const scSpec = build(inside);
      const scKey = await moduleKey(scSpec);
      if (scKey && !(await store.get(scKey))) {
        const tm0 = performance.now();
        const raw = translateRaw(scSpec);
        await saveModule(scKey, raw.bytes, raw.desc, raw.n, raw.insns);
        say(`[aot] stored shared-cache module ${scKey}: ${raw.n} functions, ${(raw.bytes.length / 2 ** 20).toFixed(1)} MiB in ${(performance.now() - tm0).toFixed(0)} ms`);
      }
    } catch (e) {
      say(`[aot] shared-cache module store skipped: ${e.message}`);
    }
  }

  await store.put(`${ident.uuid}.aot`, z);
  saved = k; savedWords = rel.words.length; stats.saves++; stats.saveBytes = z.length;
  const total = await store.usage().catch(() => -1);
  say(`[aot] cache saved: ${z.length} bytes gzip (${JSON.stringify(counts(rel))}) in ${(performance.now() - t0).toFixed(0)} ms; ${total} bytes in the store`);
}

const MOD_FORMAT = 2, MOD_MAGIC = 0x414f5431;
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
async function sha256(bytes) { return hex(await crypto.subtle.digest('SHA-256', bytes)); }
async function moduleKey(spec) {
  if (!store || !kwVer || !modulesOn()) return null;
  const h = await sha256(new Uint8Array(spec.buffer, spec.byteOffset, spec.byteLength));
  return `mod-f${MOD_FORMAT}-${kwVer}-c${caps}-fl${aotFlags()}${mem32 ? 'm' : ''}-${h.slice(0, 32)}.bin`;
}
async function loadModule(key) {
  const f = await store.get(key);
  if (!f || f.length < 32) return null;
  const [magic, n, insns, dlen, blen] = new Uint32Array(f.buffer, f.byteOffset, 5);
  if (magic !== MOD_MAGIC || 32 + dlen * 8 + blen !== f.length) { await store.remove(key).catch(() => {}); return null; }
  const desc = new BigUint64Array(f.buffer.slice(f.byteOffset + 32, f.byteOffset + 32 + dlen * 8));
  return { bytes: f.subarray(32 + dlen * 8), desc, n, insns };
}
async function saveModule(key, bytes, desc, n, insns) {
  const cap = Number(env.XNU_AOT_MODULE_MIB ?? 128) * 2 ** 20;
  if (32 + desc.length * 8 + bytes.length > cap) return;
  const f = new Uint8Array(32 + desc.length * 8 + bytes.length);
  new Uint32Array(f.buffer, 0, 5).set([MOD_MAGIC, n, insns, desc.length, bytes.length]);
  f.set(new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength), 32);
  f.set(bytes, 32 + desc.length * 8);
  await store.put(key, f);
  const mods = (await store.list()).filter((e) => e.name.startsWith('mod-')).sort((a, b) => b.mtime - a.mtime);
  let tot = 0;
  for (const [i, e] of mods.entries()) { tot += e.size; if (i >= 1 && tot > cap) await store.remove(e.name).catch(() => {}); }
}

async function warm(module, n) {
  const idx = mem32 ? 'i32' : 'i64', I = (v) => (mem32 ? Number(v) : BigInt(v));
  const sm = new WebAssembly.Memory({ initial: I(1), maximum: I(1), address: idx, shared: (caps & 8) !== 0 } as any);
  const tab = () => new WebAssembly.Table({ element: 'anyfunc', initial: I(1 + n + 2), address: idx } as any);
  const aot = tab(), g = (v, t) => new WebAssembly.Global({ value: t }, t === 'i64' ? BigInt(v) : Number(v));
  new WebAssembly.Instance(module, { env: { memory: sm, table: tab(), aot, base: g(0, 'i64'), link: g(0, 'i64'), tbase: g(1, idx) } });
  for (let i = 1; i <= n; i++) aot.get(I(i))?.(0n, 0n, 0n, 0n);
}

function translateRaw(spec, flags = aotFlags()) {
  new BigUint64Array(mem.buffer, Number(SPEC), spec.length).set(spec);
  const len = Number(ex.kw_aot_translate(cpu, SPEC, flags, WORK, WORK_LEN, OUT, OUT_LEN, RES));
  if (!len) throw new Error('kw_aot_translate failed');
  const res = new BigUint64Array(mem.buffer, Number(RES), 4);
  const bytes = new Uint8Array(mem.buffer, Number(OUT), len).slice();
  const desc = new BigUint64Array(mem.buffer, Number(res[0]), Number(res[1])).slice();
  return { bytes, desc, n: Number(desc[0]), insns: Number(res[2]) };
}

async function translate(spec) {
  const t0 = performance.now();
  const key = await moduleKey(spec).catch(() => null);
  const hit = key ? await loadModule(key).catch(() => null) : null;
  if (seq === 0 && persisted && !hit && key) {
    const have = (await store.list().catch(() => [])).filter((e) => e.name.startsWith('mod-')).map((e) => e.name);
    say(`[aot] stored module miss: want ${key}, have [${have.join(', ')}]`);
  }
  if (hit) {
    const t1 = performance.now();
    const module = await WebAssembly.compile(hit.bytes);
    warmModuleAsync(module, hit.n);
    return { module, desc: hit.desc, n: hit.n, bytes: hit.bytes.length, insns: hit.insns, translateMs: t1 - t0, compileMs: performance.now() - t1, stored: true };
  }
  const raw = translateRaw(spec);
  const t1 = performance.now();
  const module = await WebAssembly.compile(raw.bytes);
  await warm(module, raw.n);
  if (key && store) saveModule(key, raw.bytes, raw.desc, raw.n, raw.insns).catch(() => {});
  return { module, desc: raw.desc, n: raw.n, bytes: raw.bytes.length, insns: raw.insns, translateMs: t1 - t0, compileMs: performance.now() - t1, stored: false };
}

const handle = async (m) => {
  try {
    if (m.init) await init(m.init);
    else if (m.attach !== undefined) attach(m.attach, m.port);
  } catch (e) { post({ err: e.message + '\n' + e.stack }); }
};
if (node) port.on('message', handle); else globalThis.onmessage = (e) => handle(e.data);
