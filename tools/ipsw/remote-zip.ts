// A zip (an IPSW is one) read over HTTP range requests: list the central
// directory and fetch single entries without downloading the archive.
// Works in Node 18+ and in a browser (fetch; Apple's CDN sends no CORS
// headers, so a page needs a proxy, docs/disk-from-ipsw.md).
//   node tools/ipsw/remote-zip.ts URL                 list entries
//   node tools/ipsw/remote-zip.ts URL NAME [OUT]      fetch one entry (stored or deflated)
export async function rangeGet(url, start, end, fetchImpl = fetch) {   // [start, end)
  const r = await fetchImpl(url, { headers: { Range: `bytes=${start}-${end - 1}` } });
  if (r.status !== 206) throw new Error(`${url}: HTTP ${r.status} for a range request`);
  return new Uint8Array(await r.arrayBuffer());
}

export async function openRemoteZip(url, fetchImpl = fetch) {
  const head = await fetchImpl(url, { method: 'HEAD' });
  const size = Number(head.headers.get('content-length'));
  if (!size) throw new Error(`${url}: no Content-Length`);
  const tailLen = Math.min(size, 128 * 1024);
  const tail = await rangeGet(url, size - tailLen, size, fetchImpl);
  const dv = new DataView(tail.buffer);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('no end of central directory record');
  let cdOff = dv.getUint32(eocd + 16, true), cdLen = dv.getUint32(eocd + 12, true), count = dv.getUint16(eocd + 10, true);
  // ZIP64: the locator sits 20 bytes before the EOCD
  if (eocd >= 20 && dv.getUint32(eocd - 20, true) === 0x07064b50) {
    const z64 = Number(dv.getBigUint64(eocd - 20 + 8, true));
    const rec = z64 >= size - tailLen ? tail.subarray(z64 - (size - tailLen)) : await rangeGet(url, z64, z64 + 56, fetchImpl);
    const rv = new DataView(rec.buffer, rec.byteOffset);
    if (rv.getUint32(0, true) !== 0x06064b50) throw new Error('bad ZIP64 end record');
    count = Number(rv.getBigUint64(32, true)); cdLen = Number(rv.getBigUint64(40, true)); cdOff = Number(rv.getBigUint64(48, true));
  }
  const cd = cdOff >= size - tailLen ? tail.subarray(cdOff - (size - tailLen), cdOff - (size - tailLen) + cdLen) : await rangeGet(url, cdOff, cdOff + cdLen, fetchImpl);
  const cv = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
  const dec = new TextDecoder();
  const entries = [];
  for (let p = 0, i = 0; i < count; i++) {
    if (cv.getUint32(p, true) !== 0x02014b50) throw new Error(`bad central directory entry ${i}`);
    const method = cv.getUint16(p + 10, true);
    let csize = cv.getUint32(p + 20, true), usize = cv.getUint32(p + 24, true);
    const nl = cv.getUint16(p + 28, true), xl = cv.getUint16(p + 30, true), cl = cv.getUint16(p + 32, true);
    let off = cv.getUint32(p + 42, true);
    const name = dec.decode(cd.subarray(p + 46, p + 46 + nl));
    // ZIP64 extra field (id 1): the 0xffffffff fields, in order
    for (let x = p + 46 + nl; x < p + 46 + nl + xl;) {
      const id = cv.getUint16(x, true), len = cv.getUint16(x + 2, true);
      if (id === 1) {
        let q = x + 4;
        if (usize === 0xffffffff) { usize = Number(cv.getBigUint64(q, true)); q += 8; }
        if (csize === 0xffffffff) { csize = Number(cv.getBigUint64(q, true)); q += 8; }
        if (off === 0xffffffff) { off = Number(cv.getBigUint64(q, true)); q += 8; }
      }
      x += 4 + len;
    }
    entries.push({ name, method, csize, usize, off });
    p += 46 + nl + xl + cl;
  }
  // where an entry's data starts (after its local header, whose name/extra lengths may differ)
  async function dataOffset(e) {
    const lh = await rangeGet(url, e.off, e.off + 30, fetchImpl);
    const lv = new DataView(lh.buffer);
    if (lv.getUint32(0, true) !== 0x04034b50) throw new Error(`${e.name}: bad local header`);
    return e.off + 30 + lv.getUint16(26, true) + lv.getUint16(28, true);
  }
  async function read(e) {
    const at = await dataOffset(e);
    const raw = await rangeGet(url, at, at + e.csize, fetchImpl);
    if (e.method === 0) return raw;
    if (e.method !== 8) throw new Error(`${e.name}: zip method ${e.method}`);
    const ds = new DecompressionStream('deflate-raw');
    return new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(ds)).arrayBuffer());
  }
  return { url, size, entries, dataOffset, read };
}

if (typeof process !== 'undefined' && import.meta.url === `file://${process.argv[1]}`) {
  const [url, name, out] = process.argv.slice(2);
  const z = await openRemoteZip(url);
  if (!name) {
    console.log(`${z.entries.length} entries, ${(z.size / 2 ** 30).toFixed(2)} GiB`);
    for (const e of z.entries.sort((a, b) => b.csize - a.csize)) console.log(`${(e.csize / 2 ** 20).toFixed(1).padStart(10)} MiB  m${e.method}  ${e.name}`);
  } else {
    const e = z.entries.find((x) => x.name === name);
    if (!e) throw new Error(`no ${name}`);
    const data = await z.read(e);
    if (out) (await import('node:fs')).writeFileSync(out, data); else process.stdout.write(data);
  }
}
