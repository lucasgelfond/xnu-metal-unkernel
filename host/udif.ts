// Apple disk images (UDIF .dmg: UDZO, UDRW, ...) to a raw disk, for the
// site's import step (scripts/make-disk.sh writes UDZO) and the Node CLI.
//
// A UDIF file is the data fork, an XML property list, and a 512-byte "koly"
// trailer at the end. The plist's resource-fork/blkx entries are "mish"
// block tables: runs of 512-byte sectors, each stored zero-filled, raw, or
// compressed (zlib here: UDZO; DecompressionStream inflates it in browsers).
//
//   await udifExpand({ size, read(pos, len) -> Promise<Uint8Array> },
//                    (u8, pos) => void /* write sector data */, { inflate, progress })
// returns { sectors, bytes }. The raw disk is usually GPT (host/kernel.ts
// hfsVolume finds the HFS+ partition). Zero-fill runs are not written: the
// target must start zeroed (a new OPFS file or a truncated one).
const SECTOR = 512;
const T_ZERO = 0x00000000, T_RAW = 0x00000001, T_FREE = 0x00000002, T_ZLIB = 0x80000005,
  T_COMMENT = 0x7ffffffe, T_END = 0xffffffff;
const NAMES = { 0x80000004: 'ADC', 0x80000006: 'bzip2', 0x80000007: 'LZFSE', 0x80000008: 'LZMA' };

export function isUdif(trailer) {
  return trailer.length >= 512 && String.fromCharCode(...trailer.subarray(trailer.length - 512, trailer.length - 508)) === 'koly';
}

const b64 = (s) => {
  const bin = atob(s.replace(/\s+/g, ''));
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
};

// zlib (RFC 1950) inflate with the platform's DecompressionStream ("deflate")
export async function inflateStream(u8) {
  const ds = new DecompressionStream('deflate');
  const out = new Response(new Blob([u8]).stream().pipeThrough(ds));
  return new Uint8Array(await out.arrayBuffer());
}

export async function udifExpand(
  src: { size: number; read(pos: number, len: number): Promise<Uint8Array> },
  write: (u8: Uint8Array, pos: number) => void,
  { inflate = inflateStream, progress = null, concurrency = 6 }: { inflate?: (u8: Uint8Array) => Promise<Uint8Array>; progress?: ((done: number, total: number, bytes: number) => void) | null; concurrency?: number } = {},
) {
  const koly = await src.read(src.size - 512, 512);
  const k = new DataView(koly.buffer, koly.byteOffset, 512);
  if (String.fromCharCode(...koly.subarray(0, 4)) !== 'koly') throw new Error('not a UDIF disk image (no koly trailer)');
  const dataFork = Number(k.getBigUint64(0x18));
  const xmlOff = Number(k.getBigUint64(0xd8)), xmlLen = Number(k.getBigUint64(0xe0));
  const sectorCount = Number(k.getBigUint64(0x1ec));
  if (!xmlLen) throw new Error('UDIF without a property list (not handled)');
  const xml = new TextDecoder().decode(await src.read(xmlOff, xmlLen));
  const blkx = xml.match(/<key>blkx<\/key>\s*<array>([\s\S]*?)<\/array>/);
  if (!blkx) throw new Error('UDIF property list without blkx');
  const tables = [...blkx[1].matchAll(/<key>Data<\/key>\s*<data>([\s\S]*?)<\/data>/g)].map((m) => b64(m[1]));
  // runs to write, in disk order
  const runs: Array<{ type: number; sector: number; count: number; off: number; len: number }> = [];
  for (const t of tables) {
    const d = new DataView(t.buffer);
    if (d.getUint32(0) !== 0x6d697368) throw new Error('bad mish block table'); // "mish"
    const first = Number(d.getBigUint64(8)), dataOff = Number(d.getBigUint64(24));
    const n = d.getUint32(200);
    for (let i = 0; i < n; i++) {
      const o = 204 + i * 40;
      const type = d.getUint32(o);
      if (type === T_END) break;
      if (type === T_COMMENT || type === T_FREE || type === T_ZERO) continue;
      if (type !== T_RAW && type !== T_ZLIB) throw new Error(`UDIF ${NAMES[type] || '0x' + type.toString(16)} chunks are not handled (make the image with -format UDZO)`);
      runs.push({
        type, sector: first + Number(d.getBigUint64(o + 8)), count: Number(d.getBigUint64(o + 16)),
        off: dataFork + dataOff + Number(d.getBigUint64(o + 24)), len: Number(d.getBigUint64(o + 32)),
      });
    }
  }
  // Pipeline up to `concurrency` async inflates in flight while preserving ordered writes & progress callbacks.
  const ahead = Math.max(1, concurrency);
  const pend: Array<{ r: typeof runs[number]; p: Promise<Uint8Array> }> = [];
  let done = 0, bytes = 0;
  const finishOne = async () => {
    const { r, p } = pend.shift()!;
    const data = await p;
    if (data.length !== r.count * SECTOR) throw new Error(`UDIF run at sector ${r.sector}: ${data.length} bytes, expected ${r.count * SECTOR}`);
    write(data, r.sector * SECTOR);
    bytes += data.length;
    if (progress && (++done % 64 === 0 || done === runs.length)) progress(done, runs.length, bytes);
  };
  for (const r of runs) {
    const packed = await src.read(r.off, r.len);
    pend.push({ r, p: r.type === T_RAW ? Promise.resolve(packed) : inflate(packed) });
    while (pend.length >= ahead) await finishOne();
  }
  while (pend.length) await finishOne();
  return { sectors: sectorCount, bytes: sectorCount * SECTOR };
}
