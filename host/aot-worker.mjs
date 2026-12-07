// SPDX-License-Identifier: GPL-2.0-or-later
// The compile Worker of host/aot.mjs, the hub of whole-function compile. Its own kwemu instance (the kernel's kwemu.wasm over a
// memory of its own) turns a spec (the places the CPUs reached, with the code they decoded: host/aot-spec.mjs) into one wasm
// module (kw_aot_translate), and V8 compiles every function of it here (each is called once with cpu 0, which returns at once),
// so that a CPU's thread only instantiates the module, whose code is shared.
// One port per CPU (a MessageChannel the CPU's host holds the other end of). In: {t:'spec', cpu, spec, ident}; out to every
// CPU: {t:'module', module, desc, n, ...} or {t:'err'}. The specs of all CPUs are merged (union), together with what an
// earlier visit kept (the persistent cache below), into each module.
//
// The persistent cache (XNU_AOT_CACHE: on, default; XNU_AOT_CACHE_MIB: cap on what is kept, default 8): a module cannot be kept
// across boots (it names guest addresses, and the shared cache's slide differs at every boot: the kernel draws it), but the
// words of the code can: the part of the merged spec inside the shared cache, as offsets from the cache's start, gzip, in a file
// named by the cache's UUID (host/aot-store.mjs: OPFS in a browser). The first CPU that reaches the shared cache finds its slide
// and UUID (kw_aot_peek) and tells us; the file, if there, is moved to this boot's addresses and translated at once, without
// waiting for the CPUs to count arrivals. Wrong code is never run: kwemu checks each function's words against the guest's memory
// before it first runs (aot.zig validate), so a file of another cache build or of changed code only wastes the compile.
// Messages in from the host: {init: {kwemu, caps, shared, mem32, env}}, {attach: cpu, port}. Node (worker_threads) and browsers.
import { parse, build, merge, move, within, counts, size } from './aot-spec.mjs';
import { openStore, gz, ungz } from './aot-store.mjs';

const node = typeof globalThis.process?.versions?.node === 'string' && typeof globalThis.WorkerGlobalScope === 'undefined';
const port = node ? (await import('node:worker_threads')).parentPort : globalThis;
const post = (m, t) => (node ? port.postMessage(m, t) : globalThis.postMessage(m, t));
let ex = null, mem = null, cpu = 0n, caps = 0, shared = false, mem32 = false, env = {}, store = null;
const MiB = 1n << 20n;
// the layout of the private memory (kwemu's own data and stack sit below 64 MiB: its --global-base)
const CPU = 64n * MiB, SPEC = 128n * MiB, RES = 120n * MiB, WORK = 256n * MiB, WORK_LEN = 512n * MiB, OUT = 768n * MiB, OUT_LEN = 256n * MiB, TOTAL = 1024n * MiB;
const CACHE_BASE = 0x1_8000_0000, CACHE_SPAN = 0x2_0000_0000;   // the shared region (unslid): what the file keeps is inside it

const ports = new Map(), parts = new Map();
const fsm = node ? await import('node:fs') : null;
const T = (...a) => { if (fsm && process.env.XNU_AOT_TRACE) fsm.writeSync(2, `[aot-worker ${(performance.now() / 1000).toFixed(1)}] ${a.join(' ')}\n`); };
const PIC_MAGIC = 0x4349504b; // 'KPIC'
let ident = null, persisted = null, busy = false, dirty = false, seq = 0, last = '', loadedAt = 0, saved = '', picSaved = '', kwTag = '0';
let precompiled = null, precompilePromise = null, lastModule = null;
const stats = { saves: 0, saveBytes: 0, loadMs: 0, loaded: null };
const say = (text) => { for (const p of ports.values()) p.postMessage({ t: 'log', text }); };
const picSuffix = () => `.v2.${caps & 9}.${kwTag}.pic`;
const picName = (uuid) => `${uuid}${picSuffix()}`;
function hashBytes(b) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < b.length; i++) h = Math.imul(h ^ b[i], 16777619) >>> 0;
  return h.toString(16);
}

function packPic(desc, bytes, insns) {
  const out = new Uint8Array(16 + desc.byteLength + bytes.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, PIC_MAGIC, true);
  dv.setUint32(4, desc.length, true);
  dv.setUint32(8, insns >>> 0, true);
  dv.setUint32(12, bytes.byteLength, true);
  new Uint8Array(out.buffer, 16, desc.byteLength).set(new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength));
  out.set(bytes, 16 + desc.byteLength);
  return out;
}

function unpackPic(buf) {
  if (!buf || buf.byteLength < 24) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (dv.getUint32(0, true) !== PIC_MAGIC) return null;
  const descLen = dv.getUint32(4, true), insns = dv.getUint32(8, true), wasmLen = dv.getUint32(12, true);
  const descBytes = descLen * 8;
  if (16 + descBytes + wasmLen !== buf.byteLength) return null;
  const desc = new BigUint64Array(buf.slice(16, 16 + descBytes).buffer);
  const bytes = buf.subarray(16 + descBytes, 16 + descBytes + wasmLen);
  return { desc, bytes, n: Number(desc[0]), insns };
}

async function compilePicFile(uuid, name) {
  const t0 = performance.now();
  const raw = await store.get(name);
  const p = unpackPic(raw);
  if (!p || !p.n || p.desc.length > (env.descCap ?? Infinity)) return null;
  const t1 = performance.now();
  const module = await WebAssembly.compile(p.bytes);
  return { uuid, module, desc: p.desc, n: p.n, bytes: p.bytes.byteLength, insns: p.insns, translateMs: 0, compileMs: performance.now() - t1, readMs: t1 - t0 };
}

// Background Liftoff warming on the Worker thread: compiles functions into V8's shared NativeModule in small
// event-loop slices so CPU 0 hits zero lazy-compile stalls, while never delaying incoming port messages.
function warmModuleAsync(module, n) {
  if (env.XNU_AOT_WARM === '0' || !n) return;
  try {
    const idx = mem32 ? 'i32' : 'i64', I = (v) => (mem32 ? Number(v) : BigInt(v));
    const sm = new WebAssembly.Memory({ initial: I(1), maximum: I(1), address: idx, shared: (caps & 8) !== 0 });
    const tab = () => new WebAssembly.Table({ element: 'anyfunc', initial: I(1 + n + 2), address: idx });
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

async function init(m) {
  T('init');
  caps = m.caps; shared = m.shared; mem32 = m.mem32; env = m.env ?? {};
  if (m.kwTag) kwTag = String(m.kwTag);
  else if (m.kwemu instanceof Uint8Array || ArrayBuffer.isView(m.kwemu)) kwTag = hashBytes(new Uint8Array(m.kwemu.buffer, m.kwemu.byteOffset, m.kwemu.byteLength));
  else if (m.kwemu instanceof ArrayBuffer) kwTag = hashBytes(new Uint8Array(m.kwemu));
  const pages = Number(TOTAL / 65536n);
  mem = new WebAssembly.Memory({ initial: BigInt(pages), maximum: BigInt(pages), address: 'i64', shared });
  const nop = () => 0;
  const inst = new WebAssembly.Instance(m.kwemu instanceof WebAssembly.Module ? m.kwemu : new WebAssembly.Module(m.kwemu), {
    env: { memory: mem },
    unkernel: { kw_host_jit_caps: () => caps, kw_host_jit_compile: () => -1, kw_host_jit_free: nop, kw_host_aot_base: () => 1, kw_host_aot: () => -1, kw_host_aot_ready: nop, kw_host_aot_want: nop },
  });
  ex = inst.exports;
  cpu = CPU;
  ex.kw_cpu_init(cpu);
  ex.kw_set_isa(cpu, ex.kw_isa_supported() | (1n << 8n) | (1n << 9n)); // as the kernel: PAuth, its instructions as no-ops
  if (env.XNU_AOT_CACHE !== '0') {
    store = await openStore(env).catch(() => null);
    if (store?.list) {
      const suf = picSuffix();
      const files = (await store.list().catch(() => [])).filter((f) => f.endsWith(suf));
      if (files.length === 1) {
        const uuid = files[0].slice(0, -suf.length);
        precompilePromise = compilePicFile(uuid, files[0]).then((r) => {
          precompiled = r;
          if (r) warmModuleAsync(r.module, r.n);
          return r;
        }).catch(() => null);
      }
    }
  }
  T('init done, store', store?.kind);
}

function attach(c, p) {
  ports.set(c, p);
  const h = (m) => onPort(c, m);
  if (node) p.on('message', h); else p.onmessage = (e) => h(e.data);
  if (lastModule) p.postMessage(lastModule);
}

async function onPort(c, m) {
  if (m.t !== 'spec') return;
  T('spec from cpu', c, m.spec.length, 'u64', m.ident ? JSON.stringify(m.ident) : '');
  try {
    parts.set(c, parse(m.spec));
    if (m.ident && !ident) { ident = m.ident; await load(); }
  } catch (e) { post({ err: `spec of cpu ${c}: ${e.message}\n${e.stack}` }); return; }
  dirty = true;
  kick();
}

// what an earlier visit kept for this shared cache, moved to this boot's addresses (or precompiled PIC module, ready immediately)
async function load() {
  if (!store) return;
  const t0 = performance.now();
  let picMod = null;
  try {
    if (precompilePromise) await precompilePromise;
    if (precompiled && precompiled.uuid === ident.uuid) {
      picMod = precompiled;
    } else {
      picMod = await compilePicFile(ident.uuid, picName(ident.uuid));
    }
  } catch {}
  if (picMod) {
    lastModule = { t: 'module', ...picMod, delta: ident.slide, seq: ++seq, cached: true, pic: true };
    for (const p of ports.values()) p.postMessage(lastModule);
    say(`[aot] PIC cache for ${ident.uuid} (slide 0x${ident.slide.toString(16)}): ${picMod.n} functions (${picMod.insns} instructions), ${(picMod.bytes / 2 ** 20).toFixed(1)} MiB, ready in ${(performance.now() - t0).toFixed(0)} ms (precompiled ${picMod.compileMs.toFixed(0)} ms)`);
  }
  try {
    const gzb = await store.get(`${ident.uuid}.aot`);
    if (!gzb) { stats.loaded = 'none'; return; }
    const b = await ungz(gzb);
    if (b.length & 7) throw new Error('bad length');
    const spec = new BigUint64Array(b.buffer, b.byteOffset, b.length / 8);
    persisted = parse(spec);
    if (persisted.words.length > Number(env.XNU_AOT_MAX_WORDS ?? 400000)) throw new Error(`${persisted.words.length} words, over XNU_AOT_MAX_WORDS`);
    saved = key(persisted);
    if (picMod) { picSaved = saved; last = saved; }
    stats.loaded = `${gzb.length} bytes, ${JSON.stringify(counts(persisted))}`;
  } catch (e) { stats.loaded = `unusable (${e.message})`; persisted = null; await store.remove(`${ident.uuid}.aot`).catch(() => {}); }
  stats.loadMs = performance.now() - t0;
  if (!picMod) say(`[aot] cache for ${ident.uuid} (slide 0x${ident.slide.toString(16)}): ${stats.loaded}, read in ${stats.loadMs.toFixed(0)} ms`);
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
  // A module is some 150 bytes of wasm per instruction, and its descriptor (below) some 2-4 words per instruction: the CPUs are told to
  // count only hotter places when their own snapshots alone pass XNU_AOT_MAX_WORDS (default 400000, ~60 MiB), or when the descriptor does not fit.
  const max = Number(env.XNU_AOT_MAX_WORDS ?? 400000);
  if (parts.size && [...parts.values()].some((x) => x.words.length > max)) for (const p of ports.values()) p.postMessage({ t: 'raise' });
  const k = key(merged);
  if (k === last) return;
  last = k;
  // (a module's descriptor goes to the snapshot buffer of each CPU's registry, which holds env.descCap u64: the functions' words, some 4x the code)
  let r = null;
  const tries = [merged];
  for (let i = 0; i < tries.length; i++) {
    const cand = tries[i];
    const spec = build(cand);
    T('translate', spec.length, 'u64');
    r = await translate(spec);
    T('translated', r?.n, 'functions', 'descriptor', r?.desc.length, 'of', env.descCap);
    if (!r || r.desc.length <= (env.descCap ?? Infinity)) { merged = cand; break; }
    say(`[aot] descriptor of ${r.desc.length} u64 does not fit the registry's ${env.descCap}: ${i === 0 ? 'trying less code' : 'nothing translated'}`);
    r = null;
    for (const p of ports.values()) p.postMessage({ t: 'raise' });
    if (i === 0) {
      for (const x of [persisted && ident ? move(persisted, slideBase) : null, parts.size ? merge([...parts.values()]) : null]) if (x && x.words.length < cand.words.length) tries.push(x);
      tries.sort((a, b) => (a === merged ? -1 : b === merged ? 1 : b.words.length - a.words.length));
    }
  }
  if (!r || !r.n) return;
  lastModule = { t: 'module', ...r, seq: ++seq, cached: !!persisted };
  for (const p of ports.values()) p.postMessage(lastModule); // a Module is shared with every CPU's thread
  say(`[aot] module ${seq}: ${r.n} functions, ${(r.bytes / 2 ** 20).toFixed(1)} MiB, spec ${JSON.stringify(counts(merged))}${persisted ? ' (with the kept code)' : ''}`);
  if (ident && store) await save(merged, slideBase);
}

// keep the part of the merged spec inside the shared cache, as offsets from its start (at most XNU_AOT_CACHE_MIB of it)
async function save(merged, slideBase) {
  const inside = within(merged, slideBase, slideBase + CACHE_SPAN);
  if (!inside.runs.length) return;
  const rel = move(inside, -slideBase);
  const k = key(rel);
  if (k === saved) return;
  if (rel.words.length > Number(env.XNU_AOT_MAX_WORDS ?? 400000)) return;   // (a kept file must make a module of its own)
  const cap = Number(env.XNU_AOT_CACHE_MIB ?? 8) * 2 ** 20;
  if (size(rel) > cap * 1.0 * 4) { say(`[aot] cache not saved: ${(size(rel) / 2 ** 20).toFixed(1)} MiB of code is over the cap of ${cap / 2 ** 20} MiB (gzip ~4x)`); return; }
  const t0 = performance.now();
  const b = build(rel);
  const z = await gz(new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
  if (z.length > cap) { say(`[aot] cache not saved: ${(z.length / 2 ** 20).toFixed(1)} MiB gzip is over the cap of ${cap / 2 ** 20} MiB`); return; }
  await store.put(`${ident.uuid}.aot`, z);
  saved = k; stats.saves++; stats.saveBytes = z.length;
  // Also persist a slide-independent PIC wasm module so subsequent boots skip kw_aot_translate completely.
  if (picSaved !== k) {
    try {
      const tp = performance.now();
      const unslid = build(move(rel, CACHE_BASE));
      const pr = translateRaw(unslid, (20 | 256 | 1 << 30) >>> 0);
      if (pr && pr.n && pr.desc.length <= (env.descCap ?? Infinity)) {
        const blob = packPic(pr.desc, pr.bytes, pr.insns);
        const picCap = Math.max(48 * 2 ** 20, cap * 6);
        if (blob.byteLength <= picCap) {
          await store.put(picName(ident.uuid), blob);
          picSaved = k;
          say(`[aot] PIC cache saved: ${(blob.byteLength / 2 ** 20).toFixed(1)} MiB (${pr.n} functions) in ${(performance.now() - tp).toFixed(0)} ms`);
        }
      }
    } catch (e) { say(`[aot] PIC cache save failed: ${e.message}`); }
  }
  const total = await store.usage().catch(() => -1);
  say(`[aot] cache saved: ${z.length} bytes gzip (${JSON.stringify(counts(rel))}) in ${(performance.now() - t0).toFixed(0)} ms; ${total} bytes in the store`);
}

function translateRaw(spec, flags) {
  const t0 = performance.now();
  new BigUint64Array(mem.buffer, Number(SPEC), spec.length).set(spec);
  const len = Number(ex.kw_aot_translate(cpu, SPEC, flags, WORK, WORK_LEN, OUT, OUT_LEN, RES));
  if (!len) throw new Error('kw_aot_translate failed');
  const res = new BigUint64Array(mem.buffer, Number(RES), 4);
  const bytes = new Uint8Array(mem.buffer, Number(OUT), len).slice();
  const desc = new BigUint64Array(mem.buffer, Number(res[0]), Number(res[1])).slice();
  return { desc, bytes, n: Number(desc[0]), insns: Number(res[2]), translateMs: performance.now() - t0 };
}

async function translate(spec) {
  const tr = translateRaw(spec, (20 | 1 << 30) >>> 0);
  const t1 = performance.now();
  const module = await WebAssembly.compile(tr.bytes);
  if (env.XNU_AOT_EAGER === '1') {
    const idx = mem32 ? 'i32' : 'i64', I = (v) => (mem32 ? Number(v) : BigInt(v));
    const sm = new WebAssembly.Memory({ initial: I(1), maximum: I(1), address: idx, shared: (caps & 8) !== 0 });
    const tab = () => new WebAssembly.Table({ element: 'anyfunc', initial: I(1 + tr.n + 2), address: idx });
    const aot = tab(), g = (v, t) => new WebAssembly.Global({ value: t }, t === 'i64' ? BigInt(v) : Number(v));
    new WebAssembly.Instance(module, { env: { memory: sm, table: tab(), aot, base: g(0, 'i64'), link: g(0, 'i64'), tbase: g(1, idx) } });
    for (let i = 1; i <= tr.n; i++) aot.get(I(i))?.(0n, 0n, 0n, 0n);
  }
  return { module, desc: tr.desc, n: tr.n, bytes: tr.bytes.byteLength, insns: tr.insns, translateMs: tr.translateMs, compileMs: performance.now() - t1 };
}

const handle = async (m) => {
  try {
    if (m.init) await init(m.init);
    else if (m.attach !== undefined) attach(m.attach, m.port);
  } catch (e) { post({ err: e.message + '\n' + e.stack }); }
};
if (node) port.on('message', handle); else globalThis.onmessage = (e) => handle(e.data);
