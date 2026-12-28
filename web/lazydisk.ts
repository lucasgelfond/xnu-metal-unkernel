// Disks read where they are, on demand (Worker only: everything here is
// synchronous, like the kernel's disk calls):
//   - a picked file (FileReaderSync), or a URL (synchronous XHR with Range
//     requests; the server must allow them, and CORS if it is another origin);
//   - raw images as they are, and Apple disk images (UDIF .dmg: make-disk.sh's
//     UDZO) by their block table: a read inflates only the chunks it touches
//     (fflate, synchronous; ~1 MiB chunks, kept in an LRU cache).
// Writes go to an overlay of 4 KiB blocks: in memory, or (persist) in OPFS
// (overlay-NAME: block data appended, plus an index file), so a device never
// imports the whole 4-24 GB image before booting and keeps its changes.
//
// A read cache (web/diskcache.ts, `cache`: an OPFS data/index pair) sits between the guest and the source:
// granules are fetched once (with read-ahead), then read locally, also on the next boot.
//
//   const dev = lazyDisk(source, { name, ro, persist, cache })   // source: File | URL string
//   dev.read(u8, pos) / dev.write(u8, pos) / dev.size / dev.stats() / dev.close()
import { unzlibSync } from './lib/fflate.mjs';
import { diskCache, sampleHash } from './diskcache.ts';

const SECTOR = 512, BLOCK = 4096;
const T_ZERO = 0x00000000, T_RAW = 0x00000001, T_FREE = 0x00000002, T_ZLIB = 0x80000005, T_COMMENT = 0x7ffffffe, T_END = 0xffffffff;

type ByteSource = {
  size: number;
  name: string;
  at(pos: number, len: number): Uint8Array;
  fetched?: () => number;
  timing?: () => { requests: number; ms: number; over10ms: number; longestMs: number };
};

// synchronous byte sources: at(pos, len) -> Uint8Array
function fileSource(file): ByteSource {
  const fr = new FileReaderSync();
  return { size: file.size, name: file.name, at: (pos, len) => new Uint8Array(fr.readAsArrayBuffer(file.slice(pos, pos + len))) };
}
function urlSource(url): ByteSource {
  const req = (method: string, headers: Record<string, string> = {}) => {
    const x = new XMLHttpRequest();
    x.open(method, url, false);
    if (method === 'GET') x.responseType = 'arraybuffer';
    for (const [k, v] of Object.entries(headers)) x.setRequestHeader(k, v);
    x.send();
    return x;
  };
  const h = req('HEAD');
  const size = Number(h.getResponseHeader('Content-Length'));
  if (h.status !== 200 || !size) throw new Error(`${url}: HTTP ${h.status}, no size`);
  let fetched = 0, requests = 0, ms = 0, slow = 0, longest = 0;
  return {
    size, name: decodeURIComponent(new URL(url).pathname.split('/').pop() || 'disk'),
    at(pos, len) {
      const t0 = performance.now();
      const x = req('GET', { Range: `bytes=${pos}-${pos + len - 1}` });
      const dt = performance.now() - t0; requests++; ms += dt; if (dt > 10) slow++; if (dt > longest) longest = dt;
      if (x.status !== 206) throw new Error(`${url}: HTTP ${x.status} for a range request (the server must send 206)`);
      fetched += len;
      return new Uint8Array(x.response);
    },
    fetched: () => fetched,
    timing: () => ({ requests, ms: Math.round(ms), over10ms: slow, longestMs: Math.round(longest) }),
  };
}

// UDIF: the koly trailer -> the plist's blkx tables -> runs sorted by sector
function udifRuns(src) {
  const koly = src.at(src.size - 512, 512);
  if (String.fromCharCode(...koly.subarray(0, 4)) !== 'koly') return null;
  const k = new DataView(koly.buffer, koly.byteOffset, 512);
  const dataFork = Number(k.getBigUint64(0x18));
  const xmlOff = Number(k.getBigUint64(0xd8)), xmlLen = Number(k.getBigUint64(0xe0));
  const sectors = Number(k.getBigUint64(0x1ec));
  const xml = new TextDecoder().decode(src.at(xmlOff, xmlLen));
  const blkx = xml.match(/<key>blkx<\/key>\s*<array>([\s\S]*?)<\/array>/);
  if (!blkx) throw new Error('UDIF property list without blkx');
  const runs = [];
  for (const m of blkx[1].matchAll(/<key>Data<\/key>\s*<data>([\s\S]*?)<\/data>/g)) {
    const bin = atob(m[1].replace(/\s+/g, ''));
    const t = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) t[i] = bin.charCodeAt(i);
    const d = new DataView(t.buffer);
    if (d.getUint32(0) !== 0x6d697368) throw new Error('bad mish block table');
    const first = Number(d.getBigUint64(8)), dataOff = Number(d.getBigUint64(24)), n = d.getUint32(200);
    for (let i = 0; i < n; i++) {
      const o = 204 + i * 40, type = d.getUint32(o);
      if (type === T_END) break;
      if (type === T_COMMENT) continue;
      if (type !== T_ZERO && type !== T_FREE && type !== T_RAW && type !== T_ZLIB) {
        throw new Error(`UDIF chunk type 0x${type.toString(16)} is not handled (make the image with -format UDZO)`);
      }
      runs.push({ type, sector: first + Number(d.getBigUint64(o + 8)), count: Number(d.getBigUint64(o + 16)),
        off: dataFork + dataOff + Number(d.getBigUint64(o + 24)), len: Number(d.getBigUint64(o + 32)) });
    }
  }
  runs.sort((a, b) => a.sector - b.sector);
  return { runs, sectors };
}

export function lazyDisk(source, { name = null, ro = false, persist = null, cache: cacheHandles = null, cacheCap = 8 * 2 ** 30, cacheGran = 256 * 1024, cacheMiB = 64 } = {}) {
  const src: ByteSource = typeof source === 'string' ? urlSource(source) : fileSource(source);
  const udif = udifRuns(src);
  const size = udif ? udif.sectors * SECTOR : src.size;
  const st: {
    reads: number; inflates: number; inflatedBytes: number; cacheHits: number;
    overlayBlocks: number; readMs: number; readBytes: number; writes: number;
    writeMs: number; baseReads: number; baseMs: number; cacheOpenError?: string;
  } = { reads: 0, inflates: 0, inflatedBytes: 0, cacheHits: 0, overlayBlocks: 0, readMs: 0, readBytes: 0, writes: 0, writeMs: 0, baseReads: 0, baseMs: 0 };

  // inflated chunks, least recently used first (Map keeps insertion order)
  const cache = new Map();
  let cacheBytes = 0;
  const chunk = (r) => {
    let d = cache.get(r);
    if (d) { cache.delete(r); cache.set(r, d); st.cacheHits++; return d; }
    d = r.type === T_RAW ? src.at(r.off, r.count * SECTOR) : (unzlibSync as any)(src.at(r.off, r.len));
    if (d.length !== r.count * SECTOR) throw new Error(`UDIF chunk at sector ${r.sector}: ${d.length} bytes, expected ${r.count * SECTOR}`);
    st.inflates++; st.inflatedBytes += d.length;
    cache.set(r, d); cacheBytes += d.length;
    for (const [k, v] of cache) { if (cacheBytes <= cacheMiB * 2 ** 20) break; cache.delete(k); cacheBytes -= v.length; }
    return d;
  };
  // the first run that ends after sector s (binary search)
  const findRun = (s) => {
    const rs = udif.runs;
    let lo = 0, hi = rs.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (rs[mid].sector + rs[mid].count <= s) lo = mid + 1; else hi = mid; }
    return lo;
  };
  // In-memory chunk cache for uncached raw images (?cache=0 or OPFS unavailable): avoids a Chromium Blob IPC
  // (FileReaderSync.readAsArrayBuffer) on every 4-16 KiB guest read. Disabled when OPFS diskCache handles caching.
  const RAW_CHUNK = 256 * 1024;
  const rawMax = Math.max(1, Math.floor((16 * 2 ** 20) / RAW_CHUNK));
  const rawCache = new Map();
  const readRawChunked = (u8, pos) => {
    const end = pos + u8.length;
    if (u8.length >= RAW_CHUNK) { u8.set(src.at(pos, u8.length)); return; }
    for (let c = Math.floor(pos / RAW_CHUNK); c * RAW_CHUNK < end; c++) {
      let d = rawCache.get(c);
      if (d) { rawCache.delete(c); rawCache.set(c, d); st.cacheHits++; }
      else {
        const cs = c * RAW_CHUNK, cl = Math.min(RAW_CHUNK, size - cs);
        d = src.at(cs, cl);
        rawCache.set(c, d);
        while (rawCache.size > rawMax) rawCache.delete(rawCache.keys().next().value);
      }
      const s = Math.max(pos, c * RAW_CHUNK), e = Math.min(end, (c + 1) * RAW_CHUNK);
      u8.set(d.subarray(s - c * RAW_CHUNK, e - c * RAW_CHUNK), s - pos);
    }
  };
  function readBase(u8, pos) {
    if (!udif) { if (rc) u8.set(src.at(pos, u8.length)); else readRawChunked(u8, pos); return; }
    u8.fill(0);   // sectors no run covers read as zeros, like zero-fill runs
    const end = pos + u8.length;
    for (let i = findRun(Math.floor(pos / SECTOR)); i < udif.runs.length; i++) {
      const r = udif.runs[i], rs = r.sector * SECTOR, re = rs + r.count * SECTOR;
      if (rs >= end) break;
      if (r.type === T_ZERO || r.type === T_FREE) continue;
      const s = Math.max(pos, rs), e = Math.min(end, re);
      if (r.type === T_RAW && e - s < r.count * SECTOR) u8.set(src.at(r.off + (s - rs), e - s), s - pos);   // raw: only the bytes asked for
      else u8.set(chunk(r).subarray(s - rs, e - rs), s - pos);
    }
  }

  // the read cache in OPFS (web/diskcache.ts) over readBase; without handles (or if they fail), readBase itself
  let rc = null;
  if (cacheHandles) {
    try { rc = diskCache(cacheHandles, { size, gran: cacheGran, capBytes: Math.min(cacheCap, cacheHandles.room ?? Infinity), sample: sampleHash(src) }); }
    catch (e) { st.cacheOpenError = String(e); try { cacheHandles.data.close(); cacheHandles.index.close(); } catch {} }
  }
  const fetchBase = (u8, pos) => { const t = performance.now(); st.baseReads++; readBase(u8, pos); st.baseMs += performance.now() - t; };
  const readBaseC = rc ? (u8, pos) => rc.read(u8, pos, fetchBase) : fetchBase;

  // the write overlay: block number -> 4 KiB; persist: an OPFS sync handle triple { data, index, epoch }.
  // Seals (snapshots, web/snapshot.ts): the data file and the index are append-only up to a seal: a block written again after one gets a
  // new slot (and a new index record, the last record of a block wins), so the overlay as it was at the seal stays intact in the files'
  // first dataBytes / indexBytes. A snapshot names its seal; a resume cuts the files back to it (sealRevert). The seals live in `epoch`.
  const over = new Map();
  let slots = 0, indexSize = 0, seals = [], sealSlots = 0;
  const loadIndex = (limit = Infinity) => {
    over.clear();
    const sz = Math.min(persist.index.getSize(), limit);
    const n = Math.floor(sz / 8);
    const idx = new Uint32Array(Math.max(1, n * 2));
    persist.index.read(new Uint8Array(idx.buffer, 0, n * 8), { at: 0 });
    for (let i = 0; i < n; i++) over.set(idx[2 * i], { slot: idx[2 * i + 1] });
    slots = persist.data.getSize() / BLOCK;
    indexSize = n * 8;
  };
  const saveSeals = () => {
    if (!persist.epoch) return;
    const b = new TextEncoder().encode(JSON.stringify({ seals }));
    persist.epoch.truncate(0); persist.epoch.write(b, { at: 0 }); persist.epoch.flush();
    sealSlots = seals.reduce((a, x) => Math.max(a, x.dataBytes / BLOCK), 0);
  };
  if (persist) {
    loadIndex();
    try {
      const n = persist.epoch?.getSize() ?? 0;
      if (n) { const b = new Uint8Array(n); persist.epoch.read(b, { at: 0 }); seals = JSON.parse(new TextDecoder().decode(b)).seals ?? []; }
    } catch { seals = []; }
    sealSlots = seals.reduce((a, x) => Math.max(a, x.dataBytes / BLOCK), 0);
  }
  const overlayGet = (b) => {
    const o = over.get(b);
    if (!o) return null;
    if (!o.data) { o.data = new Uint8Array(BLOCK); persist.data.read(o.data, { at: o.slot * BLOCK }); }
    return o.data;
  };

  const dev = {
    size, ro, name: name || src.name, udif: !!udif,
    read(u8, pos) {
      st.reads++;
      const t0 = performance.now();
      // blocks all in the overlay need no base read
      let all = over.size > 0;
      if (all) for (let b = Math.floor(pos / BLOCK); b * BLOCK < pos + u8.length; b++) if (!over.has(b)) { all = false; break; }
      if (!all) readBaseC(u8, pos);
      if (over.size) for (let b = Math.floor(pos / BLOCK); b * BLOCK < pos + u8.length; b++) {
        const o = overlayGet(b); if (!o) continue;
        const s = Math.max(pos, b * BLOCK), e = Math.min(pos + u8.length, (b + 1) * BLOCK);
        u8.set(o.subarray(s - b * BLOCK, e - b * BLOCK), s - pos);
      }
      st.readMs += performance.now() - t0; st.readBytes += u8.length;
      return u8.length;
    },
    write(u8, pos) {
      st.writes++;
      if (!u8.length) return 0;
      const t0 = performance.now();
      const b0 = Math.floor(pos / BLOCK), b1 = Math.floor((pos + u8.length - 1) / BLOCK);
      // Fast path for multi-block writes: stage updates, batch contiguous OPFS data + index writes,
      // and commit to `over`/`slots`/`indexSize` only after OPFS writes succeed.
      const newIdx = persist ? [] : null;
      const staged = [];
      let nextSlots = slots;
      let runSlot = -1, runBlocks = null;
      const flushRun = () => {
        if (!runBlocks || !runBlocks.length) return;
        if (runBlocks.length === 1) persist.data.write(runBlocks[0], { at: runSlot * BLOCK });
        else {
          const cat = new Uint8Array(runBlocks.length * BLOCK);
          for (let i = 0; i < runBlocks.length; i++) cat.set(runBlocks[i], i * BLOCK);
          persist.data.write(cat, { at: runSlot * BLOCK });
        }
        runBlocks = null; runSlot = -1;
      };
      for (let b = b0; b <= b1; b++) {
        let prev = overlayGet(b), o;
        const s = Math.max(pos, b * BLOCK), e = Math.min(pos + u8.length, (b + 1) * BLOCK);
        if (!prev) { o = new Uint8Array(BLOCK); if (e - s < BLOCK) readBaseC(o, b * BLOCK); }
        else o = persist ? prev.slice() : prev;
        o.set(u8.subarray(s - pos, e - pos), s - b * BLOCK);
        const existing = over.get(b);
        let slot;
        if (!existing) {
          if (persist) { slot = nextSlots++; newIdx.push(b, slot); }
        } else {
          slot = existing.slot;
          if (persist && slot < sealSlots) { slot = nextSlots++; newIdx.push(b, slot); }
        }
        staged.push([b, o, slot]);
        if (persist) {
          if (runBlocks && slot === runSlot + runBlocks.length) runBlocks.push(o);
          else { flushRun(); runSlot = slot; runBlocks = [o]; }
        }
      }
      if (persist) {
        flushRun();
        if (newIdx.length) {
          const ent = new Uint32Array(newIdx);
          persist.index.write(new Uint8Array(ent.buffer), { at: indexSize });
          indexSize += ent.byteLength;
        }
        slots = nextSlots;
      }
      for (let i = 0; i < staged.length; i++) {
        const [b, o, slot] = staged[i];
        const existing = over.get(b);
        if (!existing) over.set(b, persist ? { data: o, slot } : { data: o });
        else { existing.data = o; if (persist) existing.slot = slot; }
      }
      st.writeMs += performance.now() - t0;
      return u8.length;
    },
    flush() { persist?.data.flush(); persist?.index.flush(); rc?.flush(); },
    // the overlay as it is now, sealed for a snapshot: { token, indexBytes, dataBytes } (the guest must stand still); null: nothing persists here
    seal() {
      if (!persist?.epoch) return null;
      persist.data.flush(); persist.index.flush();
      const token = Array.from(crypto.getRandomValues(new Uint8Array(8)), (x) => x.toString(16).padStart(2, '0')).join('');
      const s = { token, indexBytes: persist.index.getSize(), dataBytes: persist.data.getSize() };
      seals.push(s); saveSeals();
      return s;
    },
    sealKeep(token) { seals = seals.filter((x) => x.token === token); saveSeals(); },   // the snapshot that names it is written: older seals go
    sealDrop(token) { seals = seals.filter((x) => x.token !== token); saveSeals(); },   // it was not
    // why a snapshot's disk (its { token, indexBytes, dataBytes }) is not this one's, or null
    sealCheck(d) {
      if (!persist?.epoch) return 'this disk keeps no changes in browser storage';
      const s = seals.find((x) => x.token === d.token);
      if (!s || s.indexBytes !== d.indexBytes || s.dataBytes !== d.dataBytes) return 'the disk of that snapshot is gone (another save replaced it, or the site data was cleared)';
      if (persist.index.getSize() < d.indexBytes || persist.data.getSize() < d.dataBytes) return 'the disk is shorter than it was at the save';
      return null;
    },
    // cut the overlay back to the sealed one (what the guest wrote after the save is dropped): the resumed machine runs on it
    sealRevert(d) {
      persist.index.truncate(d.indexBytes); persist.data.truncate(d.dataBytes);
      persist.index.flush(); persist.data.flush();
      loadIndex(d.indexBytes);
      seals = seals.filter((x) => x.token === d.token); saveSeals();
    },
    stats: () => ({ ...st, ...(rc?.stats() ?? {}), overlayBlocks: over.size, fetchedBytes: src.fetched?.() ?? null, ...(src.timing?.() ?? {}) }),
    close() { persist?.data.close(); persist?.index.close(); persist?.epoch?.close(); rc?.close(); },
  };
  return dev;
}

// The OPFS overlay pair for a disk (Worker: sync access handles); null where OPFS is missing
export async function opfsOverlay(key) {
  try {
    const dir = await navigator.storage.getDirectory();
    const safe = key.replace(/[^A-Za-z0-9._-]/g, '_');
    // a page reloaded a moment ago: its Worker still holds the files until the browser has torn it down (NoModificationAllowedError)
    const open = async (n) => {
      const fh = await dir.getFileHandle(`overlay-${safe}.${n}`, { create: true });
      for (let i = 0; ; i++) {
        try { return await fh.createSyncAccessHandle(); }
        catch (e) { if (e.name !== 'NoModificationAllowedError' || i >= 50) throw e; await new Promise((r) => setTimeout(r, 100)); }
      }
    };
    const [data, index, epoch] = await Promise.all([open('data'), open('index'), open('epoch')]);
    return { data, index, epoch };
  } catch { return null; }
}