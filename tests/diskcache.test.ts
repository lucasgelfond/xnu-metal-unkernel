// web/diskcache.ts + web/lazydisk.ts in Node: random reads and writes against a reference, the cache across
// "boots" (the same handles reopened), a different image under the same key, the cap, a failing handle, and a .dmg.
//   node tests/diskcache.test.ts
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Worker-only APIs, faked
class FakeFile { b: any; size: any; name: any; constructor(buf, name = 'x.img') { this.b = buf; this.size = buf.length; this.name = name; } slice(a, b) { return this.b.subarray(a, b); } }
(globalThis as any).FileReaderSync = class { readAsArrayBuffer(u) { return u.buffer.slice(u.byteOffset, u.byteOffset + u.length); } };
class Handle {   // a FileSystemSyncAccessHandle in memory
  b: Uint8Array; fail: boolean;
  constructor() { this.b = new Uint8Array(0); this.fail = false; }
  getSize() { return this.b.length; }
  truncate(n) { const x = new Uint8Array(n); x.set(this.b.subarray(0, n)); this.b = x; }
  read(u, { at }) { if (at + u.length > this.b.length) throw new Error('short read'); u.set(this.b.subarray(at, at + u.length)); return u.length; }
  write(u, { at }) { if (this.fail) throw new Error('QuotaExceededError'); if (at + u.length > this.b.length) this.truncate(at + u.length); this.b.set(u, at); return u.length; }
  flush() {} close() {}
}
const { lazyDisk } = await import('../web/lazydisk.ts');

let seed = 12345; const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed % n; };
function image(n, tag) { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (i * 31 + (i >> 8) * 7 + tag) & 255; return b; }

function hammer(dev, ref, ops) {
  for (let i = 0; i < ops; i++) {
    const len = [512, 4096, 4096, 8192, 65536, 300000][rnd(6)], pos = rnd(ref.length - len);
    const al = rnd(3) ? pos - pos % 512 : pos;
    if (rnd(4) === 0) { const w = new Uint8Array(len).map(() => rnd(256)); dev.write(w, al); ref.set(w, al); }
    else {
      // sequential bursts too
      const u = new Uint8Array(len); dev.read(u, al);
      assert.deepEqual(u, ref.subarray(al, al + len), `read mismatch at ${al}+${len} (op ${i})`);
    }
  }
}

const N = 3 * 2 ** 20 + 12345;   // not a multiple of the granule
const img = image(N, 1);
const cache = { data: new Handle(), index: new Handle() }, ov = { data: new Handle(), index: new Handle() };
const gran = 64 * 1024;
let ref = img.slice();
let dev = lazyDisk(new FakeFile(img), { persist: ov, cache, cacheGran: gran });
hammer(dev, ref, 3000);
let s1 = dev.stats(); console.log('boot 1', s1.cacheFills, 'fills', s1.cacheGranHits, 'hits', s1.cacheReadAhead, 'read-ahead', s1.cacheBytes, 'bytes');
assert(s1.cacheFills > 0 && s1.cacheGranHits > 0);
// sequential scan widens the window
{ const u = new Uint8Array(4096); const d2 = lazyDisk(new FakeFile(img), { cache: { data: new Handle(), index: new Handle() }, cacheGran: gran }); for (let p = 0; p < 2 ** 20; p += 4096) d2.read(u, p); const s = d2.stats(); assert(s.cacheReadAhead > 0 && s.cacheFills < 16, JSON.stringify(s)); console.log('sequential 1 MiB:', s.cacheFills, 'fills', s.cacheReadAhead, 'read-ahead granules'); }
dev.flush();
// second boot: same handles; overlay persisted too
dev = lazyDisk(new FakeFile(img), { persist: ov, cache, cacheGran: gran });
assert(dev.stats().cacheRestored > 0);
const before = dev.stats().baseReads;
hammer(dev, ref, 3000);
console.log('boot 2', dev.stats().cacheFills - 0, 'fills (incl. new), base reads +', dev.stats().baseReads - before);
{ const u = new Uint8Array(N); dev.read(u, 0); assert.deepEqual(u, ref); }   // whole image: writes win over the cache
// fully warm: a pass over everything, then a pass with the source gone
dev.close();
const dead = new FakeFile(img); dead.slice = () => { throw new Error('source touched'); };
// source sampling reads the source: a warm cache needs the source for the 16 samples only
let touched = 0; const spy = new FakeFile(img); const sl = spy.slice.bind(spy); spy.slice = (a, b) => { touched += b - a; return sl(a, b); };
{
  const c2 = { data: new Handle(), index: new Handle() }; const d = lazyDisk(spy, { cache: c2, cacheGran: gran, cacheCap: 1 << 30 });
  const u = new Uint8Array(N); d.read(u, 0); assert.deepEqual(u, img); d.close();
  touched = 0; const d3 = lazyDisk(spy, { cache: c2, cacheGran: gran }); d3.read(u, 0); assert.deepEqual(u, img);
  console.log('warm full read touched the source for', touched, 'bytes (identity samples only)'); assert(touched <= 16 * 4096 + 512);
  // a different image, same size, same key: the cache is dropped
  const other = image(N, 2); const d4 = lazyDisk(new FakeFile(other), { cache: c2, cacheGran: gran });
  assert.equal(d4.stats().cacheRestored, 0); d4.read(u, 0); assert.deepEqual(u, other); console.log('different image: cache reset, reads correct');
}
// cap: reads stay right once the cache is full
{
  const d = lazyDisk(new FakeFile(img), { cache: { data: new Handle(), index: new Handle() }, cacheGran: gran, cacheCap: 5 * gran });
  const r = img.slice(); hammer(d, r, 1500); const s = d.stats(); assert(s.cacheBytes <= 5 * gran && s.cacheFull > 0, JSON.stringify(s)); console.log('cap: stopped at', s.cacheBytes, 'bytes, reads right');
}
// a handle that fails (quota): the cache switches off, reads stay right
{
  const c = { data: new Handle(), index: new Handle() }; const d = lazyDisk(new FakeFile(img), { cache: c, cacheGran: gran });
  const r = img.slice(); hammer(d, r, 200); c.data.fail = true; hammer(d, r, 800); assert(d.stats().cacheErrors > 0); console.log('failing cache write: carried on uncached');
}
// a torn index (entry past the data): dropped, not trusted
{
  const c = { data: new Handle(), index: new Handle() }; const d = lazyDisk(new FakeFile(img), { cache: c, cacheGran: gran });
  const u = new Uint8Array(4096); d.read(u, 0); d.read(u, 2 ** 20);
  c.data.truncate(gran);   // the second granule's data never made it
  const d2 = lazyDisk(new FakeFile(img), { cache: c, cacheGran: gran }); const r = new Uint8Array(4096); d2.read(r, 2 ** 20); assert.deepEqual(r, img.subarray(2 ** 20, 2 ** 20 + 4096)); console.log('torn index: dropped, reads right');
}
// a real .dmg (UDZO)
if (process.platform === 'darwin') {
  const dir = mkdtempSync(join(tmpdir(), 'dc-'));
  try {
    const src = join(dir, 'src'); execSync(`mkdir ${src}`);
    for (let i = 0; i < 40; i++) writeFileSync(join(src, `f${i}`), image(300000 + i * 777, i));
    execSync(`hdiutil create -quiet -srcfolder ${src} -format UDZO -fs HFS+ ${join(dir, 'a.dmg')}`);
    execSync(`hdiutil convert -quiet ${join(dir, 'a.dmg')} -format UDRW -o ${join(dir, 'raw')}`);
    const dmg = new FakeFile(new Uint8Array(readFileSync(join(dir, 'a.dmg'))), 'a.dmg'), raw = new Uint8Array(readFileSync(join(dir, 'raw.dmg')));
    const c = { data: new Handle(), index: new Handle() };
    let d = lazyDisk(dmg, { cache: c, cacheGran: gran }); assert(d.udif && d.size === raw.length, `${d.size} ${raw.length}`);
    const d0 = lazyDisk(dmg, {}); const ref0 = new Uint8Array(raw.length); d0.read(ref0, 0);   // uncached read of the .dmg is the reference (its tail differs from hdiutil's raw conversion: GPT backup)
    { let bad = -1; for (let i = 0; i < 17000000; i++) if (ref0[i] !== raw[i]) { bad = i; break; } assert.equal(bad, -1, `dmg vs raw at ${bad}`); }
    const r = ref0.slice(); hammer(d, r, 1500);
    const u = new Uint8Array(raw.length); d.read(u, 0); assert.deepEqual(u, r); d.close();
    console.log('dmg:', raw.length, 'bytes, cache', c.data.getSize(), 'bytes, reads and writes right');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
console.log('ok');
