// The snapshot file, for any host (Node: tools/xnu-node/snapshot.ts; the page's Worker: web/snapshot.ts). What a host passes in:
//   codec  { name, sync, compress(u8) -> u8 | Promise, decompress(u8, rawLength) -> u8 | Promise }   zstd in Node, gzip (CompressionStream) in the page
//   hash   { name, create() -> { update(bytes | string), digest() -> 32 bytes } }                    sha256 in Node, host/fasthash.ts in the page
//   out    (bytes) => void, appends to the file being written (sequential)
//   src    { size, read(length, position) -> Uint8Array }, synchronous (a file descriptor, an OPFS FileSystemSyncAccessHandle)
// The layout (XNUWSNP2): "XNUWSNP2", parts (each one compressed block: the memory's runs, kwemu's JIT modules, the host GPU's state),
// the header (JSON: what the parts are), u32 its length, the checksum of all that (32 bytes).
// Where a codec is asynchronous (a Promise from compress/decompress) the functions here return a Promise; where it is not, they finish
// before they return (the kernel's synchronous fiber loop cannot wait): drive() does that.
import { stampMismatch } from './snapshot.ts';
export const CHUNK = 16 << 10, PART = 8 << 20, MAGIC = 'XNUWSNP2', SUM = 32, TAIL = 4 + SUM;
const isThen = (v) => v && typeof v.then === 'function';

// runs a generator that yields Promises where it must wait: its result at once when none was yielded, else a Promise of it
export function drive(gen) {
  let r = gen.next();
  while (!r.done && !isThen(r.value)) r = gen.next(r.value);
  if (r.done) return r.value;
  return (async () => {
    for (;;) {
      if (r.done) return r.value;
      let v;
      try { v = await r.value; } catch (e) { r = gen.throw(e); continue; }
      r = gen.next(v);
    }
  })();
}

// a memory's 16 KiB pages that are not zero, joined into runs of at most PART bytes: [offset, length]. touched (optional, a host that
// knows which pages were ever written: one flag per page) skips the others without reading them.
export function nonzeroRuns(u8, touched = null) {
  const runs = [], len = u8.byteLength, aligned = (u8.byteOffset & 3) === 0;
  const wlen = aligned ? Math.floor(len / 4) : 0;
  const w = aligned ? new Uint32Array(u8.buffer, u8.byteOffset, wlen) : null, n = CHUNK / 4;
  if (touched && (u8.byteOffset || touched.length !== Math.ceil(len / CHUNK))) touched = null;
  const isZero = (off) => {
    if (touched && !touched[off / CHUNK]) return true;
    const b1 = Math.min(len, off + CHUNK);
    if (w) {
      const a = off / 4, e = Math.min(wlen, a + n);
      let i = a;
      for (; i + 3 < e; i += 4) if ((w[i] | w[i + 1] | w[i + 2] | w[i + 3]) !== 0) return false;
      for (; i < e; i++) if (w[i] !== 0) return false;
      for (let j = e * 4; j < b1; j++) if (u8[j] !== 0) return false;
      return true;
    }
    for (let j = off; j < b1; j++) if (u8[j] !== 0) return false;
    return true;
  };
  for (let off = 0; off < len;) {
    if (isZero(off)) { off += CHUNK; continue; }
    let end = off + CHUNK;
    while (end < len && end - off < PART && !isZero(end)) end += CHUNK;
    runs.push([off, Math.min(end, len) - off]);
    off = end;
  }
  return runs;
}

// a hash of a memory's contents: where its pages that are not zero are, and what they hold (runs may be cut differently: adjacent ones count as one)
export function memoryHasher(size, hash) {
  const h = hash.create(); h.update(`memory ${size}`);
  let from = -1, end = -1;
  const close = () => { if (from >= 0) h.update(`|${from}-${end}`); };
  return { add([off, n], u8) { if (off !== end) { close(); from = off; } h.update(u8.subarray(off, off + n)); end = off + n; }, hex() { close(); return hex(h.digest()); } };
}
export function memoryHash(u8, hash, runs = nonzeroRuns(u8)) {
  const h = memoryHasher(u8.byteLength, hash);
  for (const r of runs) h.add(r, u8);
  return h.hex();
}
export const hex = (b: Iterable<number> | ArrayLike<number>) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

// the runs of several parts of about PART bytes
function* grouped(runs) {
  let g = [], n = 0;
  for (const r of runs) { if (n + r[1] > PART && g.length) { yield g; g = []; n = 0; } g.push(r); n += r[1]; }
  if (g.length) yield g;
}

export const planesToJson = (p) => p && JSON.parse(JSON.stringify(p, (k, v) => (v instanceof Uint8Array || v instanceof Uint8ClampedArray ? { b64: b64(v), type: v.constructor.name } : typeof v === 'bigint' ? { big: String(v) } : v)));
export const planesFromJson = (meta) => meta.planes && JSON.parse(JSON.stringify(meta.planes), (k, v) => (v === null || typeof v !== 'object' ? v : v.b64 !== undefined ? new (globalThis as any)[v.type](unb64(v.b64).buffer) : v.big !== undefined ? BigInt(v.big) : v));
function b64(u8) { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); }
function unb64(s) { const bin = atob(s), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; }

// The file's body, as a generator (it yields a Promise where it waits: a part's compression, a texture read back, and is given what it resolved to).
// state: { meta, memory: Uint8Array, jit, gpu (host/gpustate.ts), planes }; opts: { codec, hash, out, id, stamp, extra, disk, touched }.
// -> { raw, packed, runs, gpuMs }
export function* writeSnapshot(state, { codec, hash, out: sink, id, stamp = {}, extra = {}, disk = null, touched = null }) {
  const u8 = state.memory, sum = hash.create();
  let packed = 0, raw = 0;
  const out = (b) => { sum.update(b); sink(b); };
  let packMs = 0;
  const part = function* (b) { const t = performance.now(); const z = yield codec.compress(b); packMs += performance.now() - t; out(z); packed += z.length; return z.length; };
  out(new TextEncoder().encode(MAGIC));
  // memory: [compressed length, offset, length, offset, length...] of each part
  const tScan = performance.now(), runs = nonzeroRuns(u8, touched), scanMs = performance.now() - tScan, mh = memoryHasher(u8.byteLength, hash), mem = [], buf = new Uint8Array(PART);
  // an asynchronous codec compresses several parts at once (CompressionStream: ~60 MB/s each, on threads of the browser); they are written in order
  const ahead = codec.sync ? 1 : 4, pend = [];
  const finish = function* () {
    const [i, p, t] = pend.shift(), z = yield p;
    packMs += performance.now() - t; out(z); packed += z.length; mem[i][0] = z.length;
  };
  for (const g of grouped(runs)) {
    let n = 0;
    const b = codec.sync ? buf : new Uint8Array(g.reduce((a, r) => a + r[1], 0));
    for (const r of g) { b.set(u8.subarray(r[0], r[0] + r[1]), n); n += r[1]; mh.add(r, u8); }
    mem.push([0, ...g.flat()]);
    pend.push([mem.length - 1, codec.compress(b.subarray(0, n)), performance.now()]);
    raw += n;
    while (pend.length >= ahead) yield* finish();
  }
  while (pend.length) yield* finish();
  // kwemu's JIT modules: [u32 slot][u32 length][bytes]..., a few MiB
  let jit = null;
  if (state.jit?.length) {
    const recs = [];
    for (const [slot, bytes] of state.jit) {
      const h = new Uint8Array(8), d = new DataView(h.buffer); d.setUint32(0, slot >>> 0, true); d.setUint32(4, bytes.length, true);
      recs.push(h, bytes);
    }
    const all = new Uint8Array(recs.reduce((a, r) => a + r.length, 0));
    let at = 0; for (const r of recs) { all.set(r, at); at += r.length; }
    jit = { count: state.jit.length, zLen: yield* part(all) };
  }
  let gpu = null;
  if (state.gpu) {   // its textures are read back one after another, as they are written
    const t1 = performance.now();
    gpu = { sizes: [] };
    const add = function* (b) { gpu.sizes.push([b.length, yield* part(b)]); };
    yield* add(new TextEncoder().encode(state.gpu.json));
    for (const b of state.gpu.blobs) yield* add(b);
    for (const it = state.gpu.textures(); ;) { const r = yield it.next(); if (r.done) break; yield* add(r.value); }
    gpu.ms = Math.round(performance.now() - t1);
  }
  const header = new TextEncoder().encode(JSON.stringify({ ...state.meta, id, codec: codec.name, hash: hash.name, memSha: mh.hex(), mem, jit, gpu, planes: planesToJson(state.planes), disk, stamp, extra }));
  const len = new Uint8Array(4); new DataView(len.buffer).setUint32(0, header.length, true);
  out(header); out(len);
  sink(sum.digest());
  return { raw, packed, runs: runs.length, gpuMs: gpu?.ms, scanMs: Math.round(scanMs), packMs: Math.round(packMs) };
}

// { meta } of a file that checks out, or { refused: why }; changes nothing. stamp: this machine's. disk(meta.disk) -> why not, or null.
// skipBodyHash: verify MAGIC/header/stamp/disk upfront without scanning the whole file twice; caller verifies the body checksum while streaming parts.
export function checkSnapshot(src, { codec, hash, stamp, disk = null, skipBodyHash = false }) {
  try {
    const size = src.size;
    if (size < MAGIC.length + TAIL) return { refused: 'not a snapshot (too short)' };
    const magicBytes = src.read(8, 0);
    if (new TextDecoder().decode(magicBytes) !== MAGIC) return { refused: 'not a snapshot' };
    const tail = src.read(TAIL, size - TAIL);
    const hlen = new DataView(tail.buffer, tail.byteOffset, 4).getUint32(0, true);
    if (hlen === 0 || MAGIC.length + hlen + TAIL > size) return { refused: 'damaged (bad header length)' };
    const headerBytes = src.read(hlen, size - TAIL - hlen);
    const meta = JSON.parse(new TextDecoder().decode(headerBytes));
    if (meta.version !== 2) return { refused: `snapshot version ${meta.version}` };
    if (meta.codec !== codec.name || meta.hash !== hash.name) return { refused: `another host's file (${meta.codec}/${meta.hash}, here ${codec.name}/${hash.name})` };
    const bad = stampMismatch(meta.stamp, stamp);
    if (bad) return { refused: `another machine (${bad})` };
    const d = disk?.(meta);
    if (d) return { refused: d };
    const expectedSum = tail.subarray(4);
    if (!skipBodyHash) {
      const sum = hash.create();
      for (let pos = 0; pos < size - SUM; pos += 8 << 20) sum.update(src.read(Math.min(8 << 20, size - SUM - pos), pos));
      const got = sum.digest();
      for (let i = 0; i < SUM; i++) if (got[i] !== expectedSum[i]) return { refused: 'damaged (its checksum differs)' };
    }
    return { meta, magicBytes, headerBytes, lenBytes: tail.subarray(0, 4), expectedSum };
  } catch (e) {
    return { refused: `unreadable (${e.message})` };
  }
}

const jitAt = (meta) => MAGIC.length + meta.mem.reduce((a, p) => a + p[0], 0);
export const savedBytes = (meta) => meta.mem.reduce((a, [, ...runs]) => a + runs.reduce((b, v, i) => b + (i % 2 ? v : 0), 0), 0);

// for createKernel().restore(meta, writeMemory): the memory (zero but for what its module's data segments filled, which restore() clears), then
// what it holds is compared with the saved one's hash. A Promise where the codec is asynchronous.
// Pipelines up to 4 concurrent decompressions for asynchronous codecs (browser DecompressionStream).
export function memoryWriter(src, meta, { codec, hash, onRead = null }) {
  return (u8) => drive((function* () {
    const mh = memoryHasher(u8.byteLength, hash);
    const ahead = codec.sync ? 1 : 4, pend = [];
    let pos = MAGIC.length;
    const finish = function* () {
      const [runs, p] = pend.shift(), d = yield p;
      let n = 0;
      for (let i = 0; i < runs.length; i += 2) { u8.set(d.subarray(n, n + runs[i + 1]), runs[i]); n += runs[i + 1]; mh.add([runs[i], runs[i + 1]], u8); }
      if (n !== d.length) throw new Error(`a part of ${d.length} bytes, expected ${n}`);
    };
    for (const [zLen, ...runs] of meta.mem) {
      let n0 = 0; for (let i = 1; i < runs.length; i += 2) n0 += runs[i];
      const raw = src.read(zLen, pos); pos += zLen;
      if (onRead) onRead(raw);
      pend.push([runs, codec.decompress(raw, n0)]);
      while (pend.length >= ahead) yield* finish();
    }
    while (pend.length) yield* finish();
    if (mh.hex() !== meta.memSha) throw new Error('the restored memory differs from the saved one');
  })());
}

// the saved JIT modules ([slot, bytes] pairs) or null; a Promise where the codec is asynchronous
export function readJit(src, meta, { codec, onRead = null }) {
  if (!meta.jit) return null;
  return drive((function* () {
    const raw = src.read(meta.jit.zLen, jitAt(meta));
    if (onRead) onRead(raw);
    const d = yield codec.decompress(raw, 0), v = new DataView(d.buffer, d.byteOffset, d.length), out = [];
    for (let p = 0; p < d.length;) {
      const slot = v.getUint32(p, true), len = v.getUint32(p + 4, true);
      out.push([slot, d.subarray(p + 8, p + 8 + len)]);
      p += 8 + len;
    }
    return out;
  })());
}

// the host GPU's state for gpu.load(): { json, blob(i) } (the blobs are decompressed when asked for where the codec is synchronous, else in
// parallel batches of 4, here), or null; close() it. A Promise where the codec is asynchronous.
export function readGpu(src, meta, { codec, onRead = null }) {
  if (!meta.gpu) return null;
  const at = [];
  let pos = jitAt(meta) + (meta.jit?.zLen ?? 0);
  for (const [, z] of meta.gpu.sizes) { at.push(pos); pos += z; }
  const one = (i) => { const [n, z] = meta.gpu.sizes[i]; const raw = src.read(z, at[i]); if (onRead) onRead(raw); return codec.decompress(raw, n); };
  const check = (i, d) => {
    if (d.length !== meta.gpu.sizes[i][0]) throw new Error('the GPU state is damaged');
    return new Uint8Array(d.buffer.byteLength === d.length ? d.buffer : d.buffer.slice(d.byteOffset, d.byteOffset + d.length));   // (a buffer of its own: typed arrays are made over it)
  };
  const text = (u) => new TextDecoder().decode(u);
  if (codec.sync) return { json: text(check(0, one(0))), blob: (i) => check(i + 1, one(i + 1)), close() {} };
  return (async () => {
    const all = [], pend = [], ahead = 4;
    for (let i = 0; i < meta.gpu.sizes.length; i++) {
      pend.push([i, one(i)]);
      while (pend.length >= ahead) { const [idx, p] = pend.shift(); all.push(check(idx, await p)); }
    }
    while (pend.length) { const [idx, p] = pend.shift(); all.push(check(idx, await p)); }
    return { json: text(all[0]), blob: (i) => all[i + 1], close() { all.length = 0; } };
  })();
}
