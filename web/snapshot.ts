// Machine snapshots in the page's Worker: save the whole running machine into OPFS, resume it after a reload (web/worker.ts).
// The container is host/snapfile.ts (shared with Node); here: gzip parts (CompressionStream), the fast checksum (host/fasthash.ts),
// the file in OPFS (FileSystemSyncAccessHandle), and the stamp that says which machine a file belongs to.
//
// Format 3 (docs/snapshot-speed.md): the file is MAGIC, then generations, each = data blocks, the header (JSON), u32 its length, the
// header's checksum (32 bytes). The last generation is the live one; its header's manifest names every block by (offset, length, SHA-256 of
// the raw bytes). Memory is cut into UNIT-byte units: an all-zero unit has no block; a unit whose hash equals the same unit's in the
// previous generation is not written again (a re-save appends only what changed); every block is checked by its hash when it is restored.
// Memory: every unit that is not zero (no kernel-side list of the pages in use: the whole memory is looked at).
// The disk: web/lazydisk.ts's OPFS overlay is sealed at the save (a block written after it goes to a new slot), and the stamp names the
// seal; a resume cuts the overlay back to it. A snapshot is refused when its disk, the kernel build, the host code, the browser's GPU
// or the boot options are not the saved ones; nothing is changed before every check has passed.
import { fastHash } from '../host/fasthash.ts';
import { planesToJson, planesFromJson } from '../host/snapfile.ts';
import { stampMismatch } from '../host/snapshot.ts';
import { createLz4 } from './snap-lz4.ts';

export const FILE = 'machine.snap', MAGIC = 'XNUWSNP3', FORMAT = 3, SUM = 32, TAIL = 4 + SUM;
export { planesFromJson };

async function through(u8, Stream, format) {
  const s = new Stream(format), w = s.writable.getWriter();
  const fed = (async () => { await w.write(u8); await w.close(); })();
  const out = new Uint8Array(await new Response(s.readable).arrayBuffer());
  await fed;
  return out;
}
let lz4Inst = null;
const getLz4 = () => (lz4Inst ??= createLz4());
// native streams, run off the Worker's thread; 'deflate-raw' = the same deflate without gzip's header and CRC32
// 'lz4' = wasm32 LZ4 block codec (web/snap-lz4.ts), parallelised across dedicated Workers for memory units
const codecs: Record<string, any> = {};
for (const f of ['gzip', 'deflate-raw']) codecs[f] = { name: f, sync: false, compress: (u8) => through(u8, CompressionStream, f), decompress: (u8) => through(u8, DecompressionStream, f) };
codecs.lz4 = { name: 'lz4', sync: true, compress: async (u8) => getLz4().compress(u8), decompress: async (u8) => getLz4().decompress(u8) };
codecs.none = { name: 'none', sync: false, compress: async (u8) => u8, decompress: async (u8) => u8 };   // XNU_SNAP_CODEC=none: stored as is (measurement: the pause without compression)
export const codec = codecs.lz4;
export const hash = { name: 'sha256-16', create: fastHash };   // (the page's whole-file hash of format 2 is gone; blocks are SHA-256, see sha16)

function isZeroSlice(u8, off, len) {
  const base = u8.byteOffset + off;
  if ((base % 4) === 0 && (len & 3) === 0 && len <= 0x7fffffff) {
    const w = new Uint32Array(u8.buffer, base, len >>> 2);
    let i = 0;
    const e4 = w.length - 3;
    for (; i < e4; i += 4) if ((w[i] | w[i + 1] | w[i + 2] | w[i + 3]) !== 0) return false;
    for (; i < w.length; i++) if (w[i] !== 0) return false;
    return true;
  }
  for (let i = 0; i < len; i++) if (u8[off + i] !== 0) return false;
  return true;
}

// Pool of dedicated codec Workers (web/snap-codec-worker.ts) for parallel LZ4 + SHA-256 on memory units.
// Returns null when nested Workers are unavailable (e.g. Node unit tests), falling back to in-process LZ4.
function createCodecPool(n, sab) {
  if (typeof Worker === 'undefined') return null;
  const count = Math.max(1, Math.min(8, n));
  const workers = [], pend = new Map();
  let nextId = 1, rr = 0;
  try {
    for (let i = 0; i < count; i++) {
      const w = new Worker(new URL('./snap-codec-worker.ts', import.meta.url), { type: 'module', name: `snap-lz4-${i}` });
      w.onmessage = ({ data: m }) => {
        const p = pend.get(m.id);
        if (!p) return;
        pend.delete(m.id);
        if (m.error) p.reject(new Error(m.error)); else p.resolve(m);
      };
      w.onerror = (e) => {
        const err = new Error(`codec worker error: ${e.message || e}`);
        for (const p of pend.values()) p.reject(err);
        pend.clear();
      };
      if (sab) w.postMessage({ type: 'init', sab });
      workers.push(w);
    }
  } catch {
    for (const w of workers) try { w.terminate(); } catch {}
    return null;
  }
  return {
    count,
    run(msg, xfer = []) {
      const id = nextId++;
      const w = workers[rr++ % workers.length];
      return new Promise<any>((resolve, reject) => {
        pend.set(id, { resolve, reject });
        w.postMessage({ ...msg, id }, xfer);
      });
    },
    close() {
      for (const w of workers) try { w.terminate(); } catch {}
      workers.length = 0;
    },
  };
}

const sha = async (u8) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', u8)), (x) => x.toString(16).padStart(2, '0')).join('').slice(0, 16);

// the host code a saved fiber's state and the header depend on (what the Worker imports), by content
const CODE = ['host/kernel.ts', 'host/sysregs.ts', 'host/wasmsig.ts', 'host/gpu.ts', 'host/gpustate.ts', 'host/formats.ts', 'host/planes.ts', 'host/snapshot.ts', 'host/snapfile.ts', 'host/fasthash.ts',
  'web/worker.ts', 'web/snapshot.ts', 'web/snap-lz4.ts', 'web/snap-codec-worker.ts', 'web/lazydisk.ts', 'web/gpu-worker.ts',
  // several CPUs: what the other CPUs' Workers and the stop/park protocol are made of
  'host/smp/smp.ts', 'host/smp/layout.ts', 'host/smp/clock.ts', 'host/smp/rpc.ts', 'host/smp/kernel-cpu.ts', 'host/smp/gpu-channel.ts'];
export async function codeHash() {
  const parts = await Promise.all(CODE.map(async (f) => sha(new Uint8Array(await (await fetch(new URL('../' + f, import.meta.url))).arrayBuffer()))));
  return sha(new TextEncoder().encode(parts.join()));
}

const IGNORED_ENV = new Set(['XNU_TIMEOUT', 'XNU_STATS_MS', 'XNU_YIELD', 'XNU_SNAP_CODEC', 'XNU_SNAP_PAR', 'XNU_SNAP_UNIT', 'XNU_SNAP_FULL', 'XNU_AOT']);
// what a saved machine belongs to
export async function machineStamp({ kernel, kwemu, env, wisp, gpu, adapter, disk, mode, smp = null }) {
  return {
    // several CPUs: how many, and the build of the other CPUs' modules (a machine saved with another count or build is not resumed)
    cpus: smp?.ncpus ?? 0, smpBuild: smp?.others ? `${await sha(smp.others.kernel)}+${await sha(smp.others.kwemu)}` : null,
    kind: 'page', kernel: await sha(kernel), kwemu: kwemu ? await sha(kwemu) : null, code: await codeHash(),
    // (the one-time prep boot of a fresh image runs single-user with `-s` put in front of XNU_BOOTARGS and then goes multi-user in the same machine: a
    // snapshot of that machine is the same one a later boot of the prepared image resumes, so `-s` does not count)
    env: await sha(new TextEncoder().encode(JSON.stringify(Object.entries(env).filter(([k]) => !IGNORED_ENV.has(k)).map(([k, v]) => [k, k === 'XNU_BOOTARGS' ? String(v).replace(/(^|\s)-s(?=\s|$)/g, ' ').trim() : v]).filter(([k, v]) => !(k === 'XNU_BOOTARGS' && v === '')).sort()))),
    net: !!wisp, gpu: gpu ? { adapter, facts: gpu.facts } : null, disk, mode,
  };
}

async function openFile(name, create) {
  const dir = await navigator.storage.getDirectory();
  const fh = await dir.getFileHandle(name, { create });
  for (let i = 0; ; i++) {
    try { return await fh.createSyncAccessHandle(); }
    catch (e) { if (e.name !== 'NoModificationAllowedError' || i >= 50) throw e; await new Promise((r) => setTimeout(r, 100)); }
  }
}
const asSource = (h) => ({ size: h.getSize(), read(len, pos) { const b = new Uint8Array(len); if (h.read(b, { at: pos }) !== len) throw new Error('the file ends early'); return b; } });

// ---- format 3 ----
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const sha16 = async (u8) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', u8)).subarray(0, 16));   // (u8 must not be on a SharedArrayBuffer)
const sha256 = async (u8) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', u8)));
const now = () => performance.now();
export const UNIT = 256 << 10;
const zeroHashes = new Map();   // unit length -> the hash of that many zero bytes
const zeroHash = async (n) => { let h = zeroHashes.get(n); if (!h) zeroHashes.set(n, h = sha16(new Uint8Array(n))); return h; };
const par = (o?: { par?: number }) => Math.max(2, Math.min(16, o?.par || (globalThis.navigator?.hardwareConcurrency ?? 4)));

// a memory identity: the hash of its units' hashes
const memSha = (size, unit, units) => sha256(new TextEncoder().encode(`memory ${size} ${unit} ` + units.map((u) => (u ? u[0] : '0')).join()));

// { meta } of the live generation in a sync source, or { refused }
function readMeta(src) {
  try {
    const size = src.size;
    if (size < MAGIC.length + TAIL) return { refused: 'not a snapshot (too short)' };
    const magic = new TextDecoder().decode(src.read(8, 0));
    if (magic !== MAGIC) return { refused: magic.startsWith('XNUWSNP') ? `snapshot format ${magic.slice(-1)}, this build reads ${FORMAT} (saved by an older build)` : 'not a snapshot' };
    const tail = src.read(TAIL, size - TAIL), hlen = new DataView(tail.buffer, tail.byteOffset, 4).getUint32(0, true);
    if (hlen > size - TAIL - 8) return { refused: 'damaged (header length)' };
    const hb = src.read(hlen, size - TAIL - hlen), h = fastHash(); h.update(hb);
    const got = h.digest();
    for (let i = 0; i < SUM; i++) if (got[i] !== tail[4 + i]) return { refused: 'damaged (its header checksum differs; a save was cut short?)' };
    const meta = JSON.parse(new TextDecoder().decode(hb));
    if (meta.snap !== FORMAT) return { refused: `snapshot format ${meta.snap}` };
    return { meta };
  } catch (e) { return { refused: `unreadable (${e.message})` }; }
}
const liveBytes = (m) => m.mem.units.reduce((a, u) => a + (u ? u[2] : 0), 0) + (m.jit?.z ?? 0) + (m.gpu?.parts.reduce((a, p) => a + p.z, 0) ?? 0);

// Write the machine (state from kernel.requestSnapshot) into OPFS. -> { ms, raw, packed, written, reused, zero, bytes, mode, phases }
// A re-save appends to the live file when it is valid, same memory size and not mostly dead blocks (a failed one truncates back, so the old
// generation stays); else a tmp file replaces FILE. opts: { codec: 'gzip'|'deflate-raw', par, unit, full } (XNU_SNAP_*)
export async function saveMachine(state, { stamp, extra, disk, opts = {} }: { stamp: any; extra?: any; disk: any; opts?: Record<string, any> }) {
  const t0 = now(), id = Array.from(crypto.getRandomValues(new Uint8Array(6)), (x) => x.toString(16).padStart(2, '0')).join('');
  const cdc = codecs[opts.codec] || codec, unit = opts.unit || UNIT, K = par(opts), u8 = state.memory, size = u8.byteLength;
  const dir = await navigator.storage.getDirectory(), P: Record<string, number> = { zeroMs: 0, copyMs: 0, hashMs: 0, packMs: 0, writeMs: 0, waitMs: 0, jitMs: 0, gpuMs: 0, headerMs: 0 };
  // append to the live file, or start a new one
  let h = null, prev = null, tmp = null, S0 = 0, mode = 'full';
  if (!opts.full) {
    try {
      h = await openFile(FILE, false);
      const r = readMeta(asSource(h));
      if (!r.refused && r.meta.codec === cdc.name && r.meta.mem.unit === unit && r.meta.mem.size === size && h.getSize() < 1.6 * liveBytes(r.meta) + (64 << 20)) { prev = r.meta; S0 = h.getSize(); mode = 'append'; }
      else { h.close(); h = null; }
    } catch { try { h?.close(); } catch {} h = null; }
  }
  if (!h) { tmp = `${FILE}.${id}.part`; h = await openFile(tmp, true); h.truncate(0); }
  let at = S0, closed = false;
  const out = (b) => { const t = now(); for (let w = 0; w < b.length;) { const n = h.write(b.subarray(w), { at: at + w }); if (!n) throw new Error('OPFS wrote nothing (is the disk full?)'); w += n; } at += b.length; P.writeMs += now() - t; };
  const stats = { raw: 0, packed: 0, written: 0, reused: 0, zero: 0 };
  const isShared = typeof SharedArrayBuffer !== 'undefined' && u8.buffer instanceof SharedArrayBuffer;
  const pool = cdc.name === 'lz4' ? createCodecPool(K, isShared ? u8.buffer : null) : null;
  try {
    if (!prev) out(new TextEncoder().encode(MAGIC));
    // one block: all-zero units skipped before copy/hash; reused from previous generation when hash matches; else compressed
    const prevUnits = prev?.mem.units;
    const units = new Array(Math.ceil(size / unit)), pend = [];
    const maxPend = pool ? pool.count * 2 : K;
    const drain = async () => {
      const t = now(), [i, n, p] = pend.shift(), r = await p; P.waitMs += now() - t;
      if (r.hashMs) P.hashMs += r.hashMs;
      if (r.packMs) P.packMs += r.packMs;
      if (r.zero) { stats.zero++; units[i] = 0; return; }
      if (r.reused) { stats.reused++; units[i] = prevUnits[i]; return; }
      if (r.z === undefined) { units[i] = r.same; return; }
      stats.raw += n;
      units[i] = [r.h, at, r.z.length, r.zh]; out(r.z); stats.packed += r.z.length; stats.written++;
    };
    const tLoop = now();
    for (let i = 0; i < units.length; i++) {
      const a = i * unit, n = Math.min(unit, size - a);
      const tz0 = now();
      if (isZeroSlice(u8, a, n)) { P.zeroMs += now() - tz0; stats.zero++; units[i] = 0; continue; }
      P.zeroMs += now() - tz0;
      const old = prevUnits?.[i];
      if (pool) {
        if (isShared) {
          pend.push([i, n, pool.run({ op: 'save', off: u8.byteOffset + a, len: n, prevHash: old ? old[0] : null })]);
        } else {
          const tc = now(), b = u8.slice(a, a + n); P.copyMs += now() - tc;
          pend.push([i, n, pool.run({ op: 'save', b, prevHash: old ? old[0] : null }, [b.buffer])]);
        }
      } else {
        const tc = now();
        const b = new Uint8Array(n); b.set(u8.subarray(a, a + n));   // (WebCrypto and the streams refuse views of a shared memory)
        P.copyMs += now() - tc;
        pend.push([i, n, (async () => {
          const th = now(), hh = await sha16(b); P.hashMs += now() - th;
          if (old && old[0] === hh) { stats.reused++; return { same: old }; }
          const tp = now(), z = await cdc.compress(b); P.packMs += now() - tp;
          const tz = now(), zh = cdc.name === 'none' ? hh : await sha16(z); P.hashMs += now() - tz;   // of the stored bytes: openMachine checks every block with it before anything is restored
          return { h: hh, z, zh };
        })()]);
      }
      while (pend.length >= maxPend) await drain();
    }
    while (pend.length) await drain();
    P.loopMs = now() - tLoop;
    // a part (JIT modules, the GPU's state) by the same rules
    const part = async (b, old) => {
      const th = now(), hh = await sha16(b); P.hashMs += now() - th;
      if (old && old.h === hh && old.n === b.length) { stats.reused++; return old; }
      const tp = now(), z = await cdc.compress(b); P.packMs += now() - tp;
      const r = { n: b.length, off: at, z: z.length, h: hh, zh: cdc.name === 'none' ? hh : await sha16(z) }; out(z); stats.packed += z.length; stats.written++; return r;
    };
    let jit = null;
    if (state.jit?.length) {
      const t = now(), recs = [];
      for (const [slot, bytes] of state.jit) { const hd = new Uint8Array(8), d = new DataView(hd.buffer); d.setUint32(0, slot >>> 0, true); d.setUint32(4, bytes.length, true); recs.push(hd, bytes); }
      const all = new Uint8Array(recs.reduce((x, r) => x + r.length, 0));
      let o = 0; for (const r of recs) { all.set(r, o); o += r.length; }
      jit = { count: state.jit.length, ...(await part(all, prev?.jit)) };
      P.jitMs = now() - t;
    }
    let gpu = null;
    if (state.gpu) {   // its textures are read back one after another, as they are written
      const t = now(), oldp = prev?.gpu?.parts ?? [];
      gpu = { parts: [] };
      const add = async (b) => { b = b.buffer instanceof SharedArrayBuffer ? b.slice() : b; gpu.parts.push(await part(b, oldp[gpu.parts.length])); };
      await add(new TextEncoder().encode(state.gpu.json));
      for (const b of state.gpu.blobs) await add(b);
      for (const it = state.gpu.textures(); ;) { const r = await it.next(); if (r.done) break; await add(r.value); }
      gpu.ms = Math.round(now() - t); P.gpuMs = gpu.ms;
    }
    const th = now();
    const meta = { ...state.meta, snap: FORMAT, id, codec: cdc.name, hash: hash.name, mem: { unit, size, sha: await memSha(size, unit, units), units }, jit, gpu, planes: planesToJson(state.planes), disk, stamp, extra };
    const header = new TextEncoder().encode(JSON.stringify(meta)), len = new Uint8Array(4), sum = fastHash();
    new DataView(len.buffer).setUint32(0, header.length, true); sum.update(header);
    out(header); out(len); out(sum.digest());
    P.headerMs = now() - th;
    const tf = now(); h.flush(); h.close(); closed = true; P.flushMs = now() - tf;
    if (tmp) { await dir.removeEntry(FILE).catch(() => {}); await ((await dir.getFileHandle(tmp)) as any).move(FILE); }
    for (const k in P) P[k] = Math.round(P[k]);
    return { ...stats, bytes: at, ms: now() - t0, id, mode, unit, codec: cdc.name, par: K, phases: P, live: liveBytes(meta) };
  } catch (e) {
    if (!closed) { try { if (!tmp) h.truncate(S0); } catch {} try { h.close(); } catch {} }
    if (tmp) await dir.removeEntry(tmp).catch(() => {});
    throw e;
  } finally {
    pool?.close();
  }
}

// { meta, src, close } of the saved machine if it may be resumed here and now, or { refused: why }; changes nothing.
export async function openMachine({ stamp, disk }) {
  let h;
  try { h = await openFile(FILE, false); } catch (e) { return { refused: e.name === 'NotFoundError' ? 'no snapshot' : `cannot open it: ${e.message}` }; }
  const src = asSource(h), r = readMeta(src);
  const bad = r.refused || (r.meta.codec in codecs ? null : `codec ${r.meta.codec}`) || (() => { const b = stampMismatch(r.meta.stamp, stamp); return b ? `another machine (${b})` : null; })()
    || (r.meta.disk ? disk(r.meta.disk) : 'it was saved without a disk');
  if (bad) { h.close(); return { refused: bad }; }
  // every stored block against its checksum, K at a time, before the caller changes anything (the disk, the memory): a damaged file is refused here
  const t = now(), K = par(), m = r.meta, blocks = [...m.mem.units.filter(Boolean), ...(m.jit ? [[m.jit.h, m.jit.off, m.jit.z, m.jit.zh]] : []), ...(m.gpu?.parts.map((p) => [p.h, p.off, p.z, p.zh]) ?? [])];
  try {
    if (await memSha(m.mem.size, m.mem.unit, m.mem.units) !== m.mem.sha) throw new Error('the memory manifest is damaged');
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(K, blocks.length) }, async () => {
      for (let i = next++; i < blocks.length; i = next++) {
        const e = blocks[i], b = src.read(e[2], e[1]);
        if (await sha16(b) !== e[3]) throw new Error(`a stored block (at ${e[1]}) differs from its checksum`);
      }
    }));
  } catch (e) { h.close(); return { refused: `damaged (${e.message}); not restored` }; }
  restorePhases.verifyMs = Math.round(now() - t);
  return { meta: r.meta, src, close: () => h.close() };
}
// What is saved, read from the page's thread without opening the file for a Worker: { bytes, savedAt (ms), diskKey, cpus, mib } or null.
// Cheap (the header only) and not checked (openMachine checks everything); call it before a boot, while no Worker holds the file.
export async function peekMachine() {
  try {
    const f = await (await (await navigator.storage.getDirectory()).getFileHandle(FILE)).getFile(), size = f.size;
    if (size < MAGIC.length + TAIL) return null;
    if (new TextDecoder().decode(await f.slice(0, 8).arrayBuffer()) !== MAGIC) return null;
    const tail = new Uint8Array(await f.slice(size - TAIL).arrayBuffer()), hlen = new DataView(tail.buffer).getUint32(0, true);
    if (hlen > size - TAIL - 8) return null;
    const m = JSON.parse(new TextDecoder().decode(await f.slice(size - TAIL - hlen, size - TAIL).arrayBuffer()));
    return { bytes: size, savedAt: Number(BigInt(m.utcNs) / 1000000n), diskKey: m.disk?.key ?? null, cpus: m.stamp?.cpus ?? 0, mode: m.stamp?.mode ?? null, mib: Math.round(savedBytes(m) / 2 ** 20) };
  } catch { return null; }
}
export async function removeMachine() { const dir = await navigator.storage.getDirectory(); await dir.removeEntry(FILE).catch(() => {}); }

export const savedBytes = (meta) => meta.mem.units.reduce((a, u, i) => a + (u ? Math.min(meta.mem.unit, meta.mem.size - i * meta.mem.unit) : 0), 0);
export const restorePhases: Record<string, number> = {};   // the last restore's timings (readMs, unpackMs, hashMs, copyMs, loopMs)

// for createKernel().restore(meta, writeMemory): fills the fresh memory unit by unit, K at a time (read, inflate and hash are native or
// parallel across codec Workers); every unit is checked against its hash, then the manifest against the memory identity. Returns a Promise.
export function memoryWriter(src, meta, { par: kk }: { par?: number } = {}) {
  return async (u8) => {
    const { unit, size, units } = meta.mem, d = codecs[meta.codec], K = par({ par: kk }), P: Record<string, number> = { readMs: 0, unpackMs: 0, hashMs: 0, copyMs: 0 };
    if (u8.byteLength < size) throw new Error(`the memory is ${u8.byteLength} bytes, the saved one ${size}`);
    if (await memSha(size, unit, units) !== meta.mem.sha) throw new Error('the memory manifest is damaged');
    const isShared = typeof SharedArrayBuffer !== 'undefined' && u8.buffer instanceof SharedArrayBuffer;
    const pool = meta.codec === 'lz4' ? createCodecPool(K, isShared ? u8.buffer : null) : null;
    const maxPend = pool ? pool.count * 2 : K;
    const t0 = now(), pend = new Set();
    try {
      for (let i = 0; i < units.length; i++) {
        const e = units[i]; if (!e) continue;
        const n = Math.min(unit, size - i * unit);
        const task = pool ? (async () => {
          const t = now(); const z = src.read(e[2], e[1]); P.readMs += now() - t;
          const r = await pool.run({ op: 'restore', idx: i, off: isShared ? u8.byteOffset + i * unit : undefined, len: n, expectedH: e[0], z }, [z.buffer]);
          P.unpackMs += r.unpackMs; P.hashMs += r.hashMs; P.copyMs += r.copyMs;
          if (!isShared) { const tc = now(); u8.set(r.b, i * unit); P.copyMs += now() - tc; }
        })() : (async () => {
          let t = now(); const z = src.read(e[2], e[1]); P.readMs += now() - t;
          t = now(); const b = await d.decompress(z); P.unpackMs += now() - t;
          if (b.length !== n) throw new Error(`unit ${i}: ${b.length} bytes, expected ${n}`);
          t = now(); const hh = await sha16(b); P.hashMs += now() - t;
          if (hh !== e[0]) throw new Error(`unit ${i} differs from the saved one (damaged file)`);
          t = now(); u8.set(b, i * unit); P.copyMs += now() - t;
        })();
        const w = task.then(() => pend.delete(w)); pend.add(w);
        if (pend.size >= maxPend) await Promise.race(pend);   // (a failed task rejects here, or at the final await)
      }
      await Promise.all(pend);
    } finally {
      pool?.close();
    }
    P.loopMs = now() - t0;
    for (const k in P) P[k] = Math.round(P[k]);
    Object.assign(restorePhases, P);
  };
}

// the saved JIT modules ([slot, bytes] pairs) or null
export async function readJit(src, meta) {
  if (!meta.jit) return null;
  const j = meta.jit, b = await codecs[meta.codec].decompress(src.read(j.z, j.off));
  if (await sha16(b) !== j.h) throw new Error('the JIT modules are damaged');
  const v = new DataView(b.buffer, b.byteOffset, b.length), out = [];
  for (let p = 0; p < b.length;) { const len = v.getUint32(p + 4, true); out.push([v.getUint32(p, true), b.subarray(p + 8, p + 8 + len)]); p += 8 + len; }
  return out;
}

// the host GPU's state for gpu.load(): { json, blob(i), close() } or null
export async function readGpu(src, meta) {
  if (!meta.gpu) return null;
  const all = await Promise.all(meta.gpu.parts.map(async (p) => {
    const b = await codecs[meta.codec].decompress(src.read(p.z, p.off));
    if (b.length !== p.n || await sha16(b) !== p.h) throw new Error('the GPU state is damaged');
    return new Uint8Array(b.buffer.byteLength === b.length ? b.buffer : b.buffer.slice(b.byteOffset, b.byteOffset + b.length));   // (a buffer of its own: typed arrays are made over it)
  }));
  return { json: new TextDecoder().decode(all[0]), blob: (i) => all[i + 1], close() { all.length = 0; } };
}
