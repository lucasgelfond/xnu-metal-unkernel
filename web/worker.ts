// The kernel runs here, off the page's thread: host/kernel.ts is synchronous
// (Asyncify fibers, synchronous disk calls), which a Worker allows and the
// page does not. Disk images live in OPFS and are read through a
// FileSystemSyncAccessHandle (synchronous, Worker-only), so a multi-GB image
// never has to fit in memory.
//
// Messages in:  { type: 'boot', kernelUrl, kwemuUrl, ramdisk?: ArrayBuffer,
//                 diskFile?: File, diskName?: string (already in OPFS), env,
//                 direct?: true (diskFile is a raw image used in place: no OPFS copy, writes in RAM),
//                 input?: SharedArrayBuffer (keyboard ring, web/main.ts),
//                 events?: SharedArrayBuffer (GUI input records, web/main.ts),
//                 wisp?: URL (a network: unkernel's NetStack over a Wisp proxy),
//                 gpu?: { airwgslUrl, canvas?: OffscreenCanvas } (the host GPU for the guest's Metal: host/gpu.ts on
//                   navigator.gpu; frames it renders for the display are presented on canvas) }
//                 resume?: true (web/snapshot.ts: resume the machine saved in OPFS instead of booting; refused -> a normal boot),
// Messages in, later: { type: 'snapshot' } (save the running machine into OPFS: the answer is { type: 'snapshot', ok, ms, raw, packed, bytes, ... }),
//               { type: 'gpuStats' }.
// Messages out: { type: 'out', text } (console), { type: 'status', text },
//               { type: 'fb', width, height, rgba: ArrayBuffer } (the display),
//               { type: 'plane', layer, visible, src, dst, hot, display, image? } (a plane above it: web/planes.ts),
//               { type: 'gpuFrame', width, height, n } (the display shows a GPU frame on the gpu canvas),
//               { type: 'done', result, stats } or { type: 'error', message },
//               { type: 'resume', ok, ms, why? } (a resume's result), { type: 'snapshot', ... } (a save's),
//               { type: 'gpuStats', stats } (the answer to a { type: 'gpuStats' } message; the boot loop yields every ~8 ms)
import { createKernel, hfsVolume } from '../host/kernel.ts';
import { funcSigCodes } from '../host/wasmsig.ts';
import { udifExpand } from '../host/udif.ts';
import { Planes, straight } from '../host/planes.ts';
import { hfsRootOwn, hfsQuick } from '../host/hfs-rootown.ts';
import { flowsOf, resetFlows, resumeWaitMs } from '../host/snapshot.ts';
import * as snap from './snapshot.ts';

const post = (m) => self.postMessage(m);
// Batch console output: the kernel prints in small pieces, a message each is slow.
let pending = '';
let tail = '';   // the console's last 4 KiB: a snapshot keeps it (the resumed page shows the prompt the machine was at)
const print = (s) => { tail = (tail + s).slice(-4096); pending += s; if (pending.length > 4096 || s.includes('\n')) flush(); };
const flush = () => { if (pending) { post({ type: 'out', text: pending }); pending = ''; } };

async function fetchBytes(url, onProgress = null) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  const total = Number(r.headers.get('content-length')) || 0;
  if (!onProgress || !r.body || !total) return new Uint8Array(await r.arrayBuffer());
  const out = new Uint8Array(total), reader = r.body.getReader();
  let at = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (at + value.length > out.length) return new Uint8Array(await new Response(new Blob([out.subarray(0, at), value])).arrayBuffer());
    out.set(value, at); at += value.length;
    onProgress(at, total);
  }
  return at === total ? out : out.slice(0, at);
}

// Read the first MAX bytes of a ReadableStream (sections 1..5 of xnu.wasm are ~46 KiB), then cancel.
async function readHeaderFromStream(stream: ReadableStream<Uint8Array>, max = 128 * 1024): Promise<Uint8Array> {
  const out = new Uint8Array(max), reader = stream.getReader();
  let at = 0;
  try {
    while (at < max) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.byteLength, max - at);
      out.set(value.subarray(0, take), at);
      at += take;
    }
  } finally { reader.cancel().catch(() => {}); }
  return out.subarray(0, at);
}

// Stream a wasm URL directly into WebAssembly.compileStreaming (zero JS chunk copies!).
// When needHeader is true, tees the single response stream so the 128 KiB header is read from the
// same HTTP request (zero duplicate fetches, avoiding a redundant 28 MiB stream on Pages Functions).
async function fetchAndCompile(url: string, { needHeader = false, needBytes = false, onProgress = null }: { needHeader?: boolean; needBytes?: boolean; onProgress?: ((at: number, total: number) => void) | null } = {}) {
  if (needBytes || typeof WebAssembly.compileStreaming !== 'function') {
    const bytes = await fetchBytes(url, onProgress);
    const mod = await WebAssembly.compile(bytes);
    return { mod, bytes, header: bytes, tag: String(bytes.byteLength) };
  }
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  const tag = r.headers.get('etag') || r.headers.get('last-modified') || r.headers.get('content-length') || '';
  if (needHeader && r.body && typeof r.body.tee === 'function') {
    const [sCompile, sHead] = r.body.tee();
    const compileResp = new Response(sCompile, { status: r.status, statusText: r.statusText, headers: r.headers });
    const [mod, header] = await Promise.all([
      WebAssembly.compileStreaming(compileResp),
      readHeaderFromStream(sHead),
    ]);
    return { mod, bytes: null, header, tag };
  }
  const mod = await WebAssembly.compileStreaming(r);
  const header = needHeader ? await fetchBytes(url) : null;
  return { mod, bytes: null, header, tag };
}

// Before each boot: are the image's files root:wheel already, and did make-disk.sh prepare it for a multi-user boot
// (its console shell daemon)? hfsQuick looks with a few dozen reads; only an image never fixed (or an odd volume)
// takes the full catalog walk (thousands of reads: ~30 s over HTTP), which also makes the files root:wheel.
const MARKER = ['System', 'Library', 'LaunchDaemons', 'org.xnu-wasm.console.plist'];
// PREP_VERSION: bump it with every change of web/multiuser-prep.sh that existing images need (the disabled-services list, say).
// multiuser-prep.sh ends by creating /private/var/db/xnu-wasm-prep-v<PREP_VERSION>; an image with the console job but without
// this marker (prepared by an older script) gets the prep again, in single-user mode before launchd reads disabled.plist.
export const PREP_VERSION = 4;
const PREP_MARKER = ['private', 'var', 'db', `xnu-wasm-prep-v${PREP_VERSION}`];
function checkDisk(dev, name) {
  const vol = hfsVolume(dev, name, () => {});
  const q = hfsQuick(vol, MARKER);
  let r;
  if (q && q.rootOwned && (q.found || q.exact)) r = { found: q.found, changed: 0 };
  else {
    post({ type: 'status', text: `${name}: first use: making its files root:wheel (reads the whole catalog once)` });
    r = hfsRootOwn(vol, MARKER.at(-1));
  }
  const m = r.found ? hfsQuick(vol, PREP_MARKER) : null;
  r.prepCurrent = !!(m && m.found);
  return r;
}

// Copy a picked file into OPFS (streamed: images are GBs), return the sync handle.
// An Apple disk image (UDIF, e.g. make-disk.sh's UDZO) is inflated into a raw
// disk on the way; then the import makes its files root:wheel (they arrive
// owned by whoever copied them, host/hfs-rootown.ts).
async function opfsDisk(file, name, ro) {
  const dir = await navigator.storage.getDirectory();
  const fh = await dir.getFileHandle(name, { create: !!file });
  const h = await fh.createSyncAccessHandle();
  if (file) {
    post({ type: 'status', text: `copying ${file.name} (${(file.size / 2 ** 20).toFixed(0)} MiB) into OPFS` });
    h.truncate(0);
    const tail = new Uint8Array(await file.slice(Math.max(0, file.size - 512)).arrayBuffer());
    const udif = file.size >= 512 && String.fromCharCode(...tail.subarray(0, 4)) === 'koly';
    if (udif) {
      const t0 = performance.now();
      const r = await udifExpand({ size: file.size, read: async (pos, len) => new Uint8Array(await file.slice(pos, pos + len).arrayBuffer()) },
        (u8, pos) => h.write(u8, { at: pos }),
        { progress: (d, n, b) => post({ type: 'status', text: `inflating ${file.name}: ${Math.round(100 * d / n)}% (${(b / 2 ** 20).toFixed(0)} MiB)` }) });
      h.truncate(r.bytes);
      post({ type: 'status', text: `${file.name}: ${(r.bytes / 2 ** 20).toFixed(0)} MiB disk in ${((performance.now() - t0) / 1000).toFixed(1)} s` });
    } else {
      let at = 0;
      const reader = file.stream().getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        h.write(value, { at });
        at += value.length;
      }
    }
    h.flush();
  }
  const dev: any = {
    size: h.getSize(), ro,
    read: (u8, pos) => h.read(u8, { at: pos }),
    write: (u8, pos) => h.write(u8, { at: pos }),
    close: () => h.close(),
  };
  // file owners -> root:wheel on import; and whether make-disk.sh prepared
  // the image for a multi-user boot (its console shell daemon is there)
  try {
    const r = checkDisk(dev, file ? file.name : name);
    dev.multiUserReady = r.found; dev.prepCurrent = r.prepCurrent;
    if (r.changed) post({ type: 'status', text: `${file.name}: files of uid ${r.uid} made root:wheel (${r.changed})` });
  } catch (e) { post({ type: 'status', text: `${file ? file.name : name}: not HFS+ (${e.message}), owners left as they are` }); }
  if (file) h.flush();
  return dev;
}

// A raw image used where it is (?direct=1): reads straight from the picked
// File (FileReaderSync: synchronous, Worker-only; no copy into OPFS, so a
// 16-24 GB sparse image costs no browser storage), writes into a RAM overlay
// of 4 KiB blocks that is lost when the page closes. For read-mostly boots
// (single-user tests, XNU_DISK_RO=1) of images too big to import.
function fileDisk(file, ro) {
  const B = 4096, CHUNK = 256 * 1024, MAX_CHUNKS = 256; // 64 MiB LRU read-ahead cache
  const over = new Map(), cache = new Map(), fr = new FileReaderSync();
  const getChunk = (ci) => {
    let c = cache.get(ci);
    if (c) { cache.delete(ci); cache.set(ci, c); return c; }
    const start = ci * CHUNK, end = Math.min(file.size, start + CHUNK);
    c = new Uint8Array(fr.readAsArrayBuffer(file.slice(start, end)));
    if (cache.size >= MAX_CHUNKS) cache.delete(cache.keys().next().value);
    cache.set(ci, c);
    return c;
  };
  const readFile = (u8, pos) => {
    let off = 0, rem = u8.length, p = pos;
    while (rem > 0) {
      const ci = Math.floor(p / CHUNK), co = p - ci * CHUNK;
      const c = getChunk(ci);
      const n = Math.min(rem, c.length - co);
      if (n <= 0) break;
      u8.set(c.subarray(co, co + n), off);
      off += n; p += n; rem -= n;
    }
  };
  const dev: any = {
    size: file.size, ro, overlayBytes: () => over.size * B,
    read(u8, pos) {
      readFile(u8, pos);
      if (over.size) for (let b = Math.floor(pos / B); b * B < pos + u8.length; b++) {
        const o = over.get(b); if (!o) continue;
        const s = Math.max(pos, b * B), e = Math.min(pos + u8.length, (b + 1) * B);
        u8.set(o.subarray(s - b * B, e - b * B), s - pos);
      }
      return u8.length;
    },
    write(u8, pos) {
      for (let b = Math.floor(pos / B); b * B < pos + u8.length; b++) {
        let o = over.get(b);
        const s = Math.max(pos, b * B), e = Math.min(pos + u8.length, (b + 1) * B);
        if (!o) { o = new Uint8Array(B); if (e - s < B) readFile(o, b * B); over.set(b, o); }
        o.set(u8.subarray(s - pos, e - pos), s - b * B);
      }
      return u8.length;
    },
    close() {},
  };
  try {
    const r = checkDisk(dev, file.name);
    dev.multiUserReady = r.found; dev.prepCurrent = r.prepCurrent;
  } catch (e) { post({ type: 'status', text: `${file.name}: not HFS+ (${e.message})` }); }
  post({ type: 'status', text: `${file.name}: ${(file.size / 2 ** 30).toFixed(1)} GB raw image used in place (writes stay in memory)` });
  return dev;
}

// A disk read on demand (web/lazydisk.ts): a picked file (raw or UDIF .dmg) or a URL; writes in an OPFS overlay
// (persist, keyed by the file's name, size and date or the URL) or in memory
async function lazyDev(source, ro, persist = true, useCache = true) {
  const [{ lazyDisk, opfsOverlay }, { opfsCache }] = await Promise.all([
    import('./lazydisk.ts'),
    import('./diskcache.ts'),
  ]);
  const key = typeof source === 'string' ? source : `${source.name}-${source.size}-${source.lastModified}`;
  const [ov, cache] = await Promise.all([
    persist && !ro ? opfsOverlay(key) : Promise.resolve(null),
    useCache ? opfsCache(key) : Promise.resolve(null),
  ]);
  const dev: any = lazyDisk(source, { ro, persist: ov, cache });
  dev.key = key;
  try {
    const r = checkDisk(dev, dev.name);
    dev.multiUserReady = r.found; dev.prepCurrent = r.prepCurrent;
    if (r.changed) post({ type: 'status', text: `${dev.name}: files of uid ${r.uid} made root:wheel (${r.changed})` });
  } catch (e) { post({ type: 'status', text: `${dev.name}: not HFS+ (${e.message})` }); }
  post({ type: 'status', text: `${dev.name}: ${(dev.size / 2 ** 30).toFixed(1)} GB ${dev.udif ? 'disk image' : 'raw image'} read on demand${ov ? ', changes kept in browser storage' : ', changes kept in memory'}${cache ? ', reads cached in browser storage' : ''}` });
  return dev;
}

// The display (XNUWasmDisplay.cpp's scanout, BGRA with stride): frames go to
// the page as RGBA (transferred, not copied again), at most ~30 a second. A
// frame that comes too soon is kept and sent with the next one or when the
// kernel goes idle (fbFlush), so the last frame always arrives.
const FB_MS = 33;
let fbLast = 0, fbPending: [number, number, number, number] | null = null, fbMemory = null, fbArgs: [number, number, number, number] | null = null;   // fbArgs: the scanout as last given (a snapshot redraws it)   // fbMemory: the kernel's WebAssembly.Memory
// at = the scanout's offset in linear memory (a view would detach when memory grows)
function fbSend(at, w, h, stride) {
  const out = new Uint32Array(w * h);
  const src = new Uint32Array(fbMemory.buffer, at, (stride >> 2) * h);
  const sw = stride >> 2;
  for (let y = 0; y < h; y++) {
    const so = y * sw, d = y * w;
    for (let x = 0; x < w; x++) {
      const v = src[so + x];   // B G R A in memory -> R G B A, opaque (the scanout's X8 is not alpha)
      out[d + x] = 0xff000000 | ((v & 0xff) << 16) | (v & 0xff00) | ((v >>> 16) & 0xff);
    }
  }
  fbLast = performance.now(); fbPending = null;
  self.postMessage({ type: 'fb', width: w, height: h, rgba: out.buffer }, [out.buffer]);
}
function fbPresent(px, w, h, stride) {
  if (!fbMemory) return;
  fbArgs = [px.byteOffset, w, h, stride];
  if (performance.now() - fbLast >= FB_MS) fbSend(px.byteOffset, w, h, stride);
  else fbPending = [px.byteOffset, w, h, stride];
}
const fbFlush = () => { if (fbPending) fbSend(...fbPending); };
// The planes above it (the cursor: host/planes.ts): the page shows each with an element of its own (web/planes.ts). A
// message each time one changes; the picture only when that did
const planes = new Planes({ log: ((t: any) => print(t + '\n')) as any, onChange: (p, changed) => {
  const image = changed && p.image ? { width: p.image.width, height: p.image.height, rgba: straight(p.image.rgba).buffer } : null;
  self.postMessage({ type: 'plane', layer: p.layer, visible: p.visible, src: p.src, dst: p.dst, hot: p.hot, display: p.display, surface: p.surface, seed: p.seed, image }, image ? [image.rgba] : []);
} });

// Keyboard ring (web/main.ts): Int32 [0] write index, [1] read index, bytes
// from offset 8; the page writes, the kernel (blocked here) polls.
function ringInput(sab) {
  if (!sab) return null;
  const idx = new Int32Array(sab, 0, 2), bytes = new Uint8Array(sab, 8), cap = bytes.length;
  return () => {
    const r = Atomics.load(idx, 1);
    if (r === Atomics.load(idx, 0)) { flush(); fbFlush(); return -1; }   // waiting for input: show what is pending (a prompt has no newline, a frame came too soon)
    const c = bytes[r % cap];
    Atomics.store(idx, 1, r + 1);
    return c;
  };
}

// GUI events ring (web/main.ts): Int32 [0] write, [1] read index, 16-byte records
// from offset 8; the kernel's XNUWasmInput takes them (host/kernel.ts input_events)
function ringEvents(sab) {
  if (!sab) return null;
  const idx = new Int32Array(sab, 0, 2), recs = new Uint8Array(sab, 8), cap = recs.length / 16;
  return (u8, max) => {
    let r = Atomics.load(idx, 1), n = 0;
    const w = Atomics.load(idx, 0);
    for (; n < max && r < w; n++, r++) u8.set(recs.subarray((r % cap) * 16, (r % cap) * 16 + 16), n * 16);
    Atomics.store(idx, 1, r);
    return n;
  };
}

// the disk's counters (web/lazydisk.ts stats()) into the page's SharedArrayBuffer (m.diskStats: Float64 x 16),
// whenever the kernel goes idle: the page reads them at any time (the Worker answers no messages while it runs)
let diskDev = null, diskStatsView = null;
const DISK_STATS = ['reads', 'inflates', 'inflatedBytes', 'cacheHits', 'overlayBlocks', 'fetchedBytes'];
const DISK_STATS2 = ['readMs', 'readBytes', 'baseReads', 'baseMs', 'cacheFills', 'cacheGranHits', 'cacheFillBytes', 'writeMs'];   // slots 8-15
let kStats = null;   // the kernel's counters (host/kernel.ts stats): kwemu's JIT, in slots 6 and 7
function diskStatsSave() {
  if (!diskStatsView) return;
  const st = diskDev?.stats?.() ?? {};
  DISK_STATS.forEach((k, i) => { diskStatsView[i] = st[k] ?? -1; });
  DISK_STATS2.forEach((k, i) => { diskStatsView[8 + i] = st[k] ?? -1; });
  if (kStats) { diskStatsView[6] = kStats.jitCompiles ?? 0; diskStatsView[7] = kStats.jitMs ?? 0; }
}
let kRef = null, snapCtx = null, snapBusy = false, netRef = null, snapOpts: Record<string, any> = {};   // the running machine, for { type: 'snapshot' }
function askSnapshot() {
  const say = (m) => post({ type: 'snapshot', ...m });
  if (!kRef || !snapCtx) return say({ ok: false, error: 'no machine is running' });
  if (snapBusy) return say({ ok: false, error: 'a save is already under way' });
  if (!snapCtx.yields) return say({ ok: false, error: 'this boot cannot stop at a fiber switch (open the page with ?snapshot=1)' });
  snapBusy = true;
  kRef.requestSnapshot(async (state) => {   // the guest stands still until this resolves
    const t0 = performance.now();
    let seal = null;
    try {
      if (state.refused) throw new Error(state.refused);
      seal = diskDev?.seal?.();
      if (!seal) throw new Error('this disk keeps no changes in browser storage (a snapshot needs a picked disk image read on demand, not ?direct=1 or ?import=1)');
      const stamp = await snapCtx.getStamp();
      const r = await snap.saveMachine(state, { stamp, disk: { key: diskDev.key, ...seal }, extra: { flows: flowsOf(netRef), tail, fb: fbArgs }, opts: snapOpts });
      print(`[snapshot] save ${r.mode}: ${Math.round(r.ms)} ms, ${(r.bytes / 2 ** 20).toFixed(0)} MiB file (${(r.packed / 2 ** 20).toFixed(0)} MiB new), units ${r.written} written / ${r.reused} reused / ${r.zero} zero, ${r.codec}, ${r.par} in flight; ${JSON.stringify(r.phases)}\n`);
      diskDev.sealKeep(seal.token);
      say({ ok: true, mode: r.mode, written: r.written, reused: r.reused, zero: r.zero, phases: r.phases, codec: r.codec, ms: Math.round(r.ms), pauseMs: Math.round(performance.now() - t0), raw: r.raw, packed: r.packed, bytes: r.bytes, gpuMs: r.phases.gpuMs, memMiB: Math.round(state.memory.byteLength / 2 ** 20), overlayBytes: seal.dataBytes });
    } catch (e) {
      if (seal) diskDev.sealDrop(seal.token);
      say({ ok: false, error: String(e && e.message || e) });
    } finally { snapBusy = false; }
  });
}
let gpuAdapter = () => null;   // the host GPU's adapter description (vendor, architecture, device): a snapshot belongs to it
let gpuStats = null;   // () => the host GPU's counters (host/gpu.ts stats, frameRate), for { type: 'gpuStats' }
let gpuWorker = null;  // several CPUs: the host GPU's own Worker (web/gpu-worker.ts), which answers { type: 'gpuStats' } itself
let smpArea = () => null;
let gpuReqId = 0;
const gpuReplies = new Map();   // GPU Worker requests in flight (id -> resolve)
self.onmessage = async ({ data: m }) => {
  if (m.type === 'gpuStats') { if (gpuWorker) gpuWorker.postMessage(m); else post({ type: 'gpuStats', stats: gpuStats?.() ?? null }); return; }
  if (m.type === 'snapshot') { askSnapshot(); return; }
  if (m.type !== 'boot') return;
  let raw = null, diskP = null;
  try {
    const t0 = performance.now();
    // what this browser can do (web/compat.ts): stop with a clear message, pick the guest's RAM.
    // Run probeWorker() here in parallel with streaming Wasm compilation and disk open (saves ~32 ms throwaway Worker).
    const { workerBlockers, pickDram, fullBoot, moduleMemory64, gpu32Notice, probeWorker } = await import('./compat.ts');
    const capsPromise = m.needProbe ? probeWorker({ memory: false }).then((c) => { post({ type: 'caps', caps: c }); return c; }) : Promise.resolve(m.caps || {});
    if (m.fallback?.full && fullBoot(m)) {   // a Full boot goes on the memory64 kernel where it runs (web/compat.ts plan)
      m.kernelUrl = m.fallback.kernelUrl; m.kwemuUrl = m.fallback.kwemuUrl;
      post({ type: 'build', build: m.fallback.build });
      m.fallback = null;
    }
    post({ type: 'status', text: 'downloading the kernel' });
    const got = new Map(); let lastShown = 0;
    const progress = (url) => (at, total) => {
      got.set(url, [at, total]);
      const t = performance.now(); if (t - lastShown < 150) return; lastShown = t;
      let a = 0, z = 0; for (const [x, y] of got.values()) { a += x; z += y; }
      post({ type: 'status', text: `downloading the kernel: ${(a / 2 ** 20).toFixed(0)} of ${(z / 2 ** 20).toFixed(0)} MB`, progress: { phase: 'kernel', done: a, total: z } });
    };
    // Kick off all startup I/O in parallel: capability probe, streaming Wasm compile (+ secondary CPU modules),
    // disk open, network stack import, and GPU Worker init.
    const needBytes = !!m.resume;
    const sib = (u, a, b) => u.replace(new RegExp(a.replace('.', '\\.') + '$'), b);
    const ro = !!m.env.XNU_DISK_RO;
    diskP = (async () => {
      if (m.diskFile && m.direct) return fileDisk(m.diskFile, ro);
      if (m.diskUrl || (m.diskFile && m.lazy)) return await lazyDev(m.diskUrl || m.diskFile, ro, true, m.cache !== false);
      if (m.diskFile || m.diskName) {
        try { return await opfsDisk(m.diskFile, m.diskName || 'disk.img', ro); }
        catch (e) {   // no OPFS here (a private window, WebKit's ephemeral storage, the quota): read the image in place
          if (!m.diskFile) throw e;
          post({ type: 'status', text: `browser storage refused the image (${e.message}): reading it in place, changes kept in memory` });
          return await lazyDev(m.diskFile, ro, false);
        }
      }
      return null;
    })();
    const netUrl: string = '/vendor/net.mjs', wispUrl: string = '/vendor/net-wisp.mjs';
    const netP = m.wisp ? Promise.all([import(netUrl), import(wispUrl)]).then(([{ NetStack }, { wispBackend }]) => {
      const n = new NetStack({ backend: wispBackend(m.wisp), log: (t) => print(t + '\n') });
      post({ type: 'status', text: `network: Wisp ${m.wisp}` });
      netRef = n;
      return n;
    }) : Promise.resolve(null);
    // Start the SMP GPU Worker right away in parallel with wasm downloads (it only needs XNU_GPU_* env vars).
    let gpuSab = null;
    const gpuWorkerP = (m.gpu && self.navigator?.gpu && m.cpus >= 1) ? (async () => {
      const { gpuChannel, gpuChannelBuffer } = await import('../host/smp/gpu-channel.ts');
      gpuSab = gpuChannelBuffer();
      gpuWorker = new Worker(new URL('./gpu-worker.ts', import.meta.url), { type: 'module', name: 'gpu' });
      const ready = new Promise<any>((res, rej) => {
        gpuWorker.onmessage = ({ data: g }) => {
          if (g.type === 'print') print(g.text);
          else if (g.type === 'gpuReply') { const r = gpuReplies.get(g.id); gpuReplies.delete(g.id); r?.(g); }
          else if (g.type === 'ready') res(g);
          else if (g.type === 'failed') rej(new Error(g.message));
          else post(g);                           // status, gpuFrame, gpuStats: for the page
        };
        gpuWorker.onerror = (e) => rej(new Error(`the GPU Worker: ${e.message}`));
      });
      gpuWorker.postMessage({ type: 'start', gpu: { ...m.gpu }, env: { ...m.env }, sab: gpuSab }, m.gpu.canvas ? [m.gpu.canvas] : []);
      const g = await ready;
      post({ type: 'status', text: `host GPU: WebGPU in its own Worker${g.translator ? '' : ' (no shader translator)'}` });
      const ch: any = gpuChannel(gpuSab, () => smpArea(), 0, (t) => print(t + '\n'));
      gpuAdapter = () => g.adapter; ch.facts = g.facts;
      const ask = (type: string, body: Record<string, any> = {}, transfer: Transferable[] = []) => new Promise<any>((res, rej) => {
        const id = ++gpuReqId;
        gpuReplies.set(id, (r) => (r.error ? rej(new Error(r.error)) : res(r)));
        gpuWorker.postMessage({ type, id, ...body }, transfer);
      });
      ch.idle = () => ask('gpuIdle');
      ch.save = async () => {
        const r = await ask('gpuSave');
        if (r.refused) return { refused: r.refused };
        return { json: r.json, blobs: r.blobs, textureBytes: r.textureBytes, textureCount: r.textureCount, ms: r.ms,
          textures: async function* () { for (;;) { const t = await ask('gpuTexture'); if (t.done) return; yield t.value; } } };
      };
      ch.load = async (g2) => {
        const blobs = [], seen = new Set();
        for (let i = 0; ; i++) { let b; try { b = g2.blob(i); } catch { break; } if (!b) break; if (seen.has(b.buffer)) b = b.slice(); seen.add(b.buffer); blobs.push(b); }
        await ask('gpuLoad', { json: g2.json, blobs }, blobs.map((b) => b.buffer).filter((b) => b instanceof ArrayBuffer));
      };
      ch.showAgain = () => { gpuWorker.postMessage({ type: 'gpuShow' }); return true; };
      return ch;
    })() : null;
    const loadWasm = async () => {
      let kRes, kwRes;
      const fetchOthers = () => (m.cpus >= 2
        ? Promise.all([
            fetchAndCompile(sib(m.kernelUrl, 'xnu.wasm', 'xnu-cpu.wasm'), { needHeader: true, needBytes }),
            fetchAndCompile(sib(m.kwemuUrl, 'kwemu.wasm', 'kwemu-cpu.wasm'), { needBytes }),
          ])
        : Promise.resolve(null));
      let othersP = fetchOthers();
      try {
        [kRes, kwRes] = await Promise.all([
          fetchAndCompile(m.kernelUrl, { needHeader: true, needBytes, onProgress: progress(m.kernelUrl) }),
          fetchAndCompile(m.kwemuUrl, { needBytes, onProgress: progress(m.kwemuUrl) }),
        ]);
      } catch (e) {   // web/compat.ts plan(): a build without the 32-bit kernel (build/xnu32.wasm): the memory64 one
        if (!m.fallback) { othersP.catch(() => {}); throw new Error(`${e.message}${/xnu32/.test(m.kernelUrl) ? ' (this browser needs the 32-bit-memory kernel, tools/xnu-link/lower32.sh, which this site does not serve)' : ''}`); }
        othersP.catch(() => {});
        post({ type: 'status', text: `no ${m.kernelUrl}: loading the memory64 kernel` });
        m.kernelUrl = m.fallback.kernelUrl; m.kwemuUrl = m.fallback.kwemuUrl;
        othersP = fetchOthers();
        [kRes, kwRes] = await Promise.all([
          fetchAndCompile(m.kernelUrl, { needHeader: true, needBytes }),
          fetchAndCompile(m.kwemuUrl, { needBytes }),
        ]);
        post({ type: 'build', build: m.fallback.build });
      }
      const othersRes = await othersP;
      return { kRes, kwRes, othersRes };
    };
    const [caps, { kRes, kwRes, othersRes }, openedDisk] = await Promise.all([capsPromise, loadWasm(), diskP]);
    raw = openedDisk;
    const why = caps.error || !Object.keys(caps).length ? [] : workerBlockers(caps, { disk: !!(m.diskFile || m.diskName || m.diskUrl), direct: !!m.direct });
    if (why.length) throw new Error(`this browser cannot run the kernel: ${why.join('; ')}`);
    const tFetch = performance.now();
    const mem64 = moduleMemory64(kRes.header);
    m.env.XNU_DRAM_MIB = String(pickDram(m.env, m.compat || {}, { desktop: mem64 && (!!m.gpu || fullBoot(m)) }).mib);
    const gpuNotice = m.gpu && !mem64 ? gpu32Notice(m.compat || {}) : null;
    if (gpuNotice) print(`[gpu] ${gpuNotice}\n`);
    const tDisk = performance.now();
    diskDev = raw; diskStatsView = m.diskStats ? new Float64Array(m.diskStats) : null;
    if (raw && diskStatsView) {   // counters out to the page every ~250 ms of disk activity, not only when the kernel idles
      const rd = raw.read.bind(raw); let last = 0;
      raw.read = (u8, pos) => { const r = rd(u8, pos); const t = performance.now(); if (t - last > 250) { last = t; diskStatsSave(); } return r; };
    }
    if (raw) {   // single- or multi-user (web/main.ts `mode`)
      const ready = !!raw.multiUserReady;
      const multi = m.mode === 'multi' || (m.mode === 'auto' && ready);
      const prep = multi && (!ready || (!raw.prepCurrent && m.env.XNU_PREPCHECK !== '0'));   // the page types web/multiuser-prep.sh, then exit (also for a prepared image of an older prep version)
      const args = m.env.XNU_BOOTARGS || '';
      if ((!multi || prep) && !/(^|\s)-s(\s|$)/.test(args)) m.env.XNU_BOOTARGS = ('-s ' + args).trim();
      if (multi && !('XNU_AOT' in m.env)) m.env.XNU_AOT = '1';
      post({ type: 'mode', mode: multi ? 'multi' : 'single', prep });
      post({ type: 'status', text: multi ? (prep ? 'multi-user (preparing this image from single-user first)' : 'multi-user boot') : 'single-user boot' });
    }
    // ?cpus=N (N >= 2): a kernel built for several CPUs (XNU_SMP=1): created after env mutations (XNU_DRAM_MIB / XNU_BOOTARGS)
    let smp = null;
    if (m.cpus >= 1) {
      smp = {
        cpu: 0, ncpus: m.cpus,
        others: othersRes && {
          kernel: othersRes[0].mod,
          kwemu: othersRes[1].mod,
          kernelSigs: funcSigCodes(othersRes[0].header),
          env: { ...m.env },
        },
      };
    }
    const net = await netP;
    let gpu = null, gpuMem = null;
    if (gpuWorkerP) {
      gpu = await gpuWorkerP;
      smp.gpuChannel = gpuSab;
    } else if (m.gpu && self.navigator?.gpu) {
      const { startHostGpu } = await import('./gpu-host.ts');
      const h = await startHostGpu({ opts: m.gpu, env: m.env, post, print, flush, memory: () => gpuMem.buffer });
      gpu = h.gpu; gpuStats = h.stats; gpuAdapter = h.adapter;
    }
    // Defer machineStamp() (21 HTTP fetches + 30-56 MiB SHA-256) unless resuming now or snapshots are enabled.
    let stampP = null;
    const getStamp = () => (stampP ??= (async () => {
      const kBytes = kRes.bytes ?? await fetchBytes(m.kernelUrl);
      const kwBytes = kwRes.bytes ?? await fetchBytes(m.kwemuUrl);
      const smpForStamp = smp && {
        ncpus: smp.ncpus,
        others: othersRes && {
          kernel: othersRes[0].bytes ?? await fetchBytes(sib(m.kernelUrl, 'xnu.wasm', 'xnu-cpu.wasm')),
          kwemu: othersRes[1].bytes ?? await fetchBytes(sib(m.kwemuUrl, 'kwemu.wasm', 'kwemu-cpu.wasm')),
        },
      };
      return await snap.machineStamp({ kernel: kBytes, kwemu: kwBytes, env: m.env, wisp: m.wisp, gpu, adapter: gpuAdapter(), disk: raw?.key ? { key: raw.key } : null, mode: m.mode, smp: smpForStamp });
    })().catch((e) => ({ unavailable: String(e) })));
    if (m.resume) getStamp();   // overlap stamp hashing with createKernel() on resume boots
    // XNU_LOOP_WATCH=1 (measurements): the disk's counters every 30 s (reads, bytes, HTTP requests and their time)
    if (m.env.XNU_LOOP_WATCH) setInterval(() => { const st = diskDev?.stats?.(); if (st) print(`[disk] ${(performance.now() / 1000).toFixed(0)} s: ${JSON.stringify(st)}\n`); }, 30000);
    const kwTag = kwRes.tag ? kwRes.tag.replace(/[^a-zA-Z0-9._-]/g, '_') : null;
    const makeKernel = () => createKernel({
      kernel: kRes.mod, kwemu: kwRes.mod, kwTag, kernelSigs: funcSigCodes(kRes.header), smp,
      ramdisk: m.ramdisk ? new Uint8Array(m.ramdisk) : null,
      disk: raw ? hfsVolume(raw, m.diskFile?.name || m.diskName || 'disk.img', print) : null,
      env: m.env, print, input: ringInput(m.input), net,
      // idle: wait for a key (main.ts notifies on index 0) or the timer
      sleep: m.input ? ((idx) => (ms) => { fbFlush(); diskStatsSave(); Atomics.wait(idx, 0, Atomics.load(idx, 0), ms); })(new Int32Array(m.input, 0, 2)) : null,
      fb: fbPresent, planes, events: ringEvents(m.events), gpu, memoryLimitMiB: caps.memoryMiB || 0,
    });
    snapOpts = { codec: m.env.XNU_SNAP_CODEC, par: +m.env.XNU_SNAP_PAR || 0, unit: +m.env.XNU_SNAP_UNIT || 0, full: m.env.XNU_SNAP_FULL === '1' };   // (measurements: ?XNU_SNAP_CODEC=deflate-raw&XNU_SNAP_PAR=8&XNU_SNAP_FULL=1)
    let k = await makeKernel();
    const bindKernel = (inst) => {
      fbMemory = inst.memory; kStats = inst.stats;
      gpuMem = inst.memory;
      kRef = inst; snapCtx = { getStamp, smp: !!smp, yields: !!(m.wisp || m.gpu || m.env.XNU_YIELD === '1') };
      smpArea = () => inst.smp?.area;
      gpuWorker?.postMessage({ type: 'memory', memory: inst.memory });
    };
    bindKernel(k);
    if (!m.resume && m.env.XNU_YIELD === '1') getStamp();   // compute in background during snapshot-capable boots so Save sees the booted code with zero pause
    const tInst = performance.now();
    let resumed = null;
    if (m.resume) {
      post({ type: 'status', text: 'resuming the saved machine', progress: { phase: 'boot' } });
      const t1 = performance.now();
      const stamp = await getStamp();
      const o = await snap.openMachine({ stamp, disk: (d) => (!raw?.sealCheck ? 'this boot has no disk that keeps changes' : d.key !== raw.key ? `another disk image (${d.key})` : raw.sealCheck(d)) });
      if (o.refused) {
        print(`[snapshot] not resumed: ${o.refused}; a normal boot instead\n`);
        post({ type: 'resume', ok: false, why: o.refused });
      } else {
        try {
          raw.sealRevert(o.meta.disk);
          const jit = await snap.readJit(o.src, o.meta);
          await k.restore(o.meta, snap.memoryWriter(o.src, o.meta, { par: snapOpts.par }), jit);
          const tMem = performance.now();
          print(`[snapshot] resume: memory restored in ${Math.round(tMem - t1)} ms\n`);
          const g = await snap.readGpu(o.src, o.meta);
          if (g) { try { await gpu.load(g); } finally { g.close(); } }
          print(`[snapshot] resume: GPU state loaded at ${Math.round(performance.now() - t1)} ms\n`);
          const pl = snap.planesFromJson(o.meta);
          if (pl) planes.load(pl);
          const flows = netRef ? resetFlows(netRef, o.meta.extra.flows ?? []) : 0;
          const wait = resumeWaitMs(BigInt(o.meta.utcNs), BigInt(Date.now()) * 1000000n);
          if (wait) await new Promise((r) => setTimeout(r, wait));   // the guest's random generators reseed (host/snapshot.ts)
          if (o.meta.extra.tail) { print(o.meta.extra.tail); flush(); }
          const f = o.meta.extra.fb; if (f) fbSend(...(f as [number, number, number, number]));
          gpu?.showAgain();
          print(`[snapshot] resume: memory ${Math.round(tMem - t1)} ms (incl. kernel restore ${JSON.stringify(snap.restorePhases)}), total ${Math.round(performance.now() - t1)} ms\n`);
          resumed = { ok: true, phases: { ...snap.restorePhases }, ms: Math.round(performance.now() - t1), memMs: Math.round(tMem - t1), waitMs: wait, flows, mib: Math.round(snap.savedBytes(o.meta) / 2 ** 20) };
          post({ type: 'resume', ...resumed });
        } catch (e) {
          throw new Error(`the saved machine could not be restored (${e && e.message || e}); open the page without ?resume=1 for a normal boot`);
        } finally { o.close(); }
      }
    }
    post({ type: 'status', text: resumed ? 'resumed' : 'booting' });
    if (gpuNotice) post({ type: 'status', text: gpuNotice, progress: { phase: 'boot' } });
    if (!resumed) k.selfTest();
    const result = await k.boot();
    flush(); fbFlush();
    const tEnd = performance.now();
    post({
      type: 'done', result,
      stats: {
        fetchMs: Math.round(tFetch - t0), diskMs: Math.round(tDisk - tFetch),
        instantiateMs: Math.round(tInst - tDisk), bootMs: Math.round(tEnd - tInst),
        wasmMemoryMiB: Math.round(k.memory.buffer.byteLength / 2 ** 20), dramMiB: k.dramMiB, kvaTopMiB: k.kvaTopMiB,
        switches: k.stats.switches,
        jit: { compiles: (k.stats as any).jitCompiles, failures: (k.stats as any).jitFailures, ms: Math.round((k.stats as any).jitMs), bytes: (k.stats as any).jitBytes, async: (k.stats as any).jitAsync ?? 0, cached: (k.stats as any).jitCached ?? 0 },
        jsHeapMiB: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 2 ** 20) : null,
        disk: raw?.stats?.() ?? null,
      },
    });
  } catch (e) {
    flush();
    post({ type: 'error', message: String(e && e.stack || e) });
  } finally {
    if (raw) raw.close();
    else if (diskP) try { (await diskP)?.close?.(); } catch {}
  }
};
