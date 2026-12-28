// A persistent read cache for web/lazydisk.ts, in OPFS (Worker: FileSystemSyncAccessHandle, synchronous and
// local, no process hop like File.slice or the network). The disk is cut into aligned GRAN-byte granules; the first
// read that touches one fetches it from the source (with read-ahead when the guest reads sequentially) and
// appends it to a data file; an index file maps granule -> slot. Second boots read OPFS only.
// The cache holds the image as it is at the source (never the guest's writes: those stay in the overlay above),
// so it can't go stale unless the source changes: the header carries the image's size and a hash of 16 sampled
// blocks, and a different image empties it.
//
//   const c = diskCache({ data, index }, { size, gran, capBytes, sample })  // data/index: sync-handle-like
//   c.read(u8, pos, fetch)   // fetch(u8, pos): the uncached read; returns after u8 is filled
//   c.stats()  c.flush()  c.close()
const MAGIC = 0x31434458;   // 'XDC1'
const HDR = 64;

export function diskCache({ data, index }, { size, gran = 256 * 1024, capBytes = 8 * 2 ** 30, sample = 0, maxWindow = 16, memCap = 16 * 2 ** 20 }) {
  const n = Math.ceil(size / gran);
  const slotOf = new Int32Array(n).fill(-1);
  const st: {
    hits: number; memHits: number; fills: number; fillBytes: number;
    readAhead: number; full: number; errors: number;
    reset?: boolean; restored?: number; lastError?: string;
  } = { hits: 0, memHits: 0, fills: 0, fillBytes: 0, readAhead: 0, full: 0, errors: 0 };
  let slots = 0, off = false;
  // In-memory LRU of immutable source granules (key: granule index -> Uint8Array(gran)): avoids repeated
  // synchronous OPFS SyncAccessHandle.read syscalls on hot HFS+ metadata and shared-cache pages, and lets
  // fill() serve the triggering read straight from RAM instead of reading right back out of OPFS.
  const maxMem = Math.max(0, Math.floor(memCap / gran));
  const memLru = new Map();
  const memPut = (g, buf) => {
    if (!maxMem) return;
    if (memLru.has(g)) memLru.delete(g);
    memLru.set(g, buf);
    while (memLru.size > maxMem) memLru.delete(memLru.keys().next().value);
  };
  const memGet = (g) => {
    const b = memLru.get(g);
    if (!b) return null;
    memLru.delete(g); memLru.set(g, b);
    return b;
  };
  // header: magic, gran, size lo/hi, sample hash lo/hi
  const want = new Uint32Array([MAGIC, gran, size % 2 ** 32, Math.floor(size / 2 ** 32), sample >>> 0, Math.floor(sample / 2 ** 32) >>> 0]);
  const have = new Uint32Array(want.length);
  let ok = index.getSize() >= HDR;
  if (ok) { index.read(new Uint8Array(have.buffer), { at: 0 }); ok = want.every((v, i) => v === have[i]); }
  if (!ok) {   // new, or another image under the same name: start empty
    st.reset = true;
    data.truncate(0); index.truncate(0);
    const h = new Uint8Array(HDR); h.set(new Uint8Array(want.buffer));
    index.write(h, { at: 0 });
  } else {
    const cnt = Math.floor((index.getSize() - HDR) / 8), dsz = data.getSize();
    const ent = new Uint32Array(cnt * 2 || 2);
    index.read(new Uint8Array(ent.buffer, 0, cnt * 8), { at: HDR });
    for (let i = 0; i < cnt; i++) {
      const g = ent[2 * i], s = ent[2 * i + 1];
      if (g < n && (s + 1) * gran <= dsz) { slotOf[g] = s; if (s >= slots) slots = s + 1; }   // an entry past the data's end was torn: dropped
    }
    st.restored = cnt;
  }
  if (slots * gran < data.getSize()) data.truncate(slots * gran);
  let idxEnd = HDR + Math.floor((index.getSize() - HDR) / 8) * 8, lastEnd = -1, streak = 0, sinceFlush = 0;

  function fill(g, fetch) {
    // read-ahead: a streak of sequential reads widens the window (1, 2, 4 ... maxWindow granules)
    let w = streak >= 2 ? Math.min(maxWindow, 2 ** (streak - 1)) : 1;
    let cnt = 1;
    while (cnt < w && g + cnt < n && slotOf[g + cnt] < 0) cnt++;
    if (slots + cnt > capBytes / gran) { st.full++; return null; }
    const start = g * gran, len = Math.min(cnt * gran, size - start);
    const buf = new Uint8Array(cnt * gran);   // the last granule is zero-padded
    fetch(len === buf.length ? buf : buf.subarray(0, len), start);
    const s0 = slots;
    data.write(buf, { at: s0 * gran });
    const ent = new Uint32Array(cnt * 2);
    for (let i = 0; i < cnt; i++) { ent[2 * i] = g + i; ent[2 * i + 1] = s0 + i; slotOf[g + i] = s0 + i; }
    index.write(new Uint8Array(ent.buffer), { at: idxEnd });
    idxEnd += cnt * 8; slots += cnt;
    st.fills++; st.fillBytes += len; if (cnt > 1) st.readAhead += cnt - 1;
    if ((sinceFlush += cnt * gran) > 256 * 2 ** 20) { sinceFlush = 0; data.flush(); index.flush(); }
    if (maxMem) {
      // Cache each filled granule in RAM (share the single backing buffer via subarray if cnt > 1, or keep slices)
      const keep = Math.min(cnt, maxMem);
      for (let i = 0; i < keep; i++) memPut(g + i, cnt === 1 ? buf : buf.slice(i * gran, (i + 1) * gran));
    }
    return buf.subarray(0, gran);
  }

  return {
    read(u8, pos, fetch) {
      const end = pos + u8.length;
      if (off) { fetch(u8, pos); return; }
      streak = (pos >= lastEnd && pos - lastEnd <= gran) ? streak + 1 : 0;
      lastEnd = end;
      for (let g = Math.floor(pos / gran); g * gran < end; g++) {
        const s = Math.max(pos, g * gran), e = Math.min(end, (g + 1) * gran);
        const dst = u8.subarray(s - pos, e - pos), goff = s - g * gran, glen = e - s;
        if (slotOf[g] < 0) {
          let filled = null;
          try { filled = fill(g, fetch); } catch (err) { st.errors++; st.lastError = String(err); off = true; }   // quota or a lost handle: carry on uncached
          if (!filled) { fetch(dst, s); continue; }
          dst.set(filled.subarray(goff, goff + glen));
          continue;
        }
        st.hits++;
        let cached = memGet(g);
        if (cached) {
          st.memHits++;
          dst.set(cached.subarray(goff, goff + glen));
        } else {
          // Read only the requested slice from OPFS (avoids 64x read amplification on cold sub-granule hits);
          // cache full granules in RAM only when OPFS returns the full granule.
          const n = data.read(dst, { at: slotOf[g] * gran + goff });
          if (maxMem && glen === gran && n === gran) memPut(g, dst.slice());
        }
      }
    },
    stats: () => ({ cacheGranHits: st.hits, cacheMemHits: st.memHits, cacheFills: st.fills, cacheFillBytes: st.fillBytes, cacheReadAhead: st.readAhead, cacheFull: st.full, cacheErrors: st.errors, cacheBytes: slots * gran, cacheRestored: st.restored ?? 0 }),
    flush() { try { data.flush(); index.flush(); } catch {} },
    close() { try { data.flush(); index.flush(); } catch {} try { data.close(); index.close(); } catch {} },
  };
}

// FNV-1a over 16 blocks of 4 KiB spread across the source, as two 32-bit halves in one number
export function sampleHash(src) {
  let a = 0x811c9dc5, b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < 16; i++) {
    const pos = Math.max(0, Math.min(src.size - 4096, Math.floor((src.size - 4096) * i / 15)));
    const u = src.at(pos, Math.min(4096, src.size));
    for (let j = 0; j < u.length; j++) { a = Math.imul(a ^ u[j], 16777619) >>> 0; b = Math.imul(b + u[j] + j, 2246822519) >>> 0; }
  }
  return (b & 0x1fffff) * 2 ** 32 + a;
}

// The OPFS data/index pair for an image key (Worker). Other images' caches are deleted (one image at a time: a
// 24 GB image's cache is GBs). null where OPFS refuses (private window, quota, handle held elsewhere).
export async function opfsCache(key, { keepOthers = false } = {}) {
  try {
    const dir = await navigator.storage.getDirectory();
    let h = 0x811c9dc5; for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619) >>> 0;
    const safe = key.replace(/[^A-Za-z0-9._-]/g, '_').slice(-60) + '-' + h.toString(16);
    if (!keepOthers) {
      const stale = [];
      for await (const [name] of dir.entries()) if (/^cache-/.test(name) && !name.startsWith(`cache-${safe}.`)) stale.push(name);
      for (const name of stale) await dir.removeEntry(name).catch(() => {});
    }
    const open = async (x) => {
      const fh = await dir.getFileHandle(`cache-${safe}.${x}`, { create: true });
      for (let i = 0; ; i++) {   // a Worker just terminated lets go of its handle a moment later
        try { return await fh.createSyncAccessHandle(); } catch (e) { if (i >= 20) throw e; await new Promise((r) => setTimeout(r, 100)); }
      }
    };
    const [data, index, est] = await Promise.all([
      open('data'),
      open('index'),
      navigator.storage.estimate().catch(() => null),
    ]);
    const quota = est ? (est.quota - est.usage) + data.getSize() : Infinity;
    return { data, index, room: quota };
  } catch { return null; }
}
