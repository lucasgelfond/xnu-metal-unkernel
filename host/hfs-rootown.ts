// Make an HFS+ volume's files root:wheel, as the system files of a real Mac
// are. Disk images made by scripts/make-disk.sh (no sudo) hold the user's
// uid/gid on everything, and the kernel refuses some of them for that (the
// shared cache must be owned by root: vm_shared_region.c). Walks the catalog
// B-tree's leaf nodes and rewrites the BSD owner of every file and folder
// record: the uid/gid of the root folder (whoever copied the files) become
// 0/0, other owners are kept. Edits in place, outside the journal: the volume
// must be cleanly unmounted (an image straight from hdiutil is).
//
// vol: { size, read(u8, pos), write(u8, pos) } (host/kernel.ts hfsVolume()).
// Returns { records, changed, uid, gid }.
const be = (u8) => new DataView(u8.buffer, u8.byteOffset, u8.byteLength);

// find: a file name to look for (e.g. a marker make-disk.sh leaves); the
// result's `found` says whether a catalog record of that name exists.
// from: { uid, gid } to convert instead of the root folder's (files added to
// an image whose root is already root's).
//
// Then the owners the image names itself: make-disk.sh (no sudo, so it cannot
// chown, and cp drops the set-uid and set-gid bits) lists what is not plain
// root:wheel in a file called OWNERS_FILE (/System/Library/xnu-wasm): system
// accounts' homes, the desktop user's home, the set-id programs.
// A line: uid gid mode|- R|- /absolute/path   (mode octal, - = as it is;
// R = everything below the folder too). Applied on every full walk, so a later
// --from run does not give them back to root.
const OWNERS_FILE = 'xnu-wasm-owners';
export function hfsRootOwn(vol, find = null, from = null) {
  const vh = new Uint8Array(512);
  vol.read(vh, 1024);
  const h = be(vh);
  const sig = h.getUint16(0);
  if (sig !== 0x482b && sig !== 0x4858) throw new Error('not an HFS+/HFSX volume');
  const blockSize = h.getUint32(40);
  // catalogFile fork data at 0x110: logicalSize, clumpSize, totalBlocks, extents[8]
  const extents = [];
  let covered = 0;
  for (let i = 0; i < 8; i++) {
    const start = h.getUint32(0x110 + 16 + i * 8), count = h.getUint32(0x110 + 20 + i * 8);
    if (count) { extents.push({ start, count, fileBlock: covered }); covered += count; }
  }
  const catBlocks = h.getUint32(0x110 + 12);
  if (covered < catBlocks) throw new Error('catalog uses the extents overflow file: not handled');
  // byte offset on the volume of catalog file offset `off`
  const catPos = (off) => {
    const fb = Math.floor(off / blockSize);
    const e = extents.find((x) => fb >= x.fileBlock && fb < x.fileBlock + x.count);
    return (e.start + fb - e.fileBlock) * blockSize + (off % blockSize);
  };
  const readNode = (n: number, size: number) => {
    const u8 = new Uint8Array(size);
    // Coalesce contiguous blocks within a single extent into one vol.read call (2x fewer syscalls on 8 KiB nodes / 4 KiB blocks).
    for (let o = 0; o < size;) {
      const p0 = catPos(n * size + o);
      let len = Math.min(blockSize - (p0 % blockSize), size - o);
      while (o + len < size && catPos(n * size + o + len) === p0 + len) {
        len += Math.min(blockSize, size - (o + len));
      }
      vol.read(u8.subarray(o, o + len), p0);
      o += len;
    }
    return u8;
  };
  const writeNode = (n: number, size: number, u8: Uint8Array) => {
    for (let o = 0; o < size;) {
      const p0 = catPos(n * size + o);
      let len = Math.min(blockSize - (p0 % blockSize), size - o);
      while (o + len < size && catPos(n * size + o + len) === p0 + len) {
        len += Math.min(blockSize, size - (o + len));
      }
      vol.write(u8.subarray(o, o + len), p0);
      o += len;
    }
  };
  const head = new Uint8Array(512);
  vol.read(head, catPos(0));
  const nodeSize = be(head).getUint16(32);
  const firstLeaf = be(head).getUint32(24);

  // BSDInfo at offset 32 of a folder (type 1) or file (type 2) record
  const records = [];
  const folders = new Map();   // folder id -> { parent, name }
  let found = false, ownersFork = null;
  for (let n = firstLeaf; n; ) {
    const node = readNode(n, nodeSize), d = be(node);
    const next = d.getUint32(0), kind = d.getInt8(8), num = d.getUint16(10);
    if (kind !== -1) throw new Error(`catalog node ${n} is not a leaf`);
    for (let r = 0; r < num; r++) {
      const off = d.getUint16(nodeSize - 2 * (r + 1));
      const keyLen = d.getUint16(off);
      const rec = off + 2 + keyLen;
      const type = d.getInt16(rec);
      const nameIs = (want) => {   // key: keyLength, parentID, name (length, UTF-16BE)
        if (d.getUint16(off + 6) !== want.length) return false;
        for (let i = 0; i < want.length; i++) if (d.getUint16(off + 8 + 2 * i) !== want.charCodeAt(i)) return false;
        return true;
      };
      if (find && !found && type === 2) found = nameIs(find);
      if (type === 2 && !ownersFork && nameIs(OWNERS_FILE)) {   // its data fork: logicalSize, clump, blocks, extents[8]
        ownersFork = { size: d.getUint32(rec + 92), extents: [] };
        for (let i = 0; i < 8; i++) ownersFork.extents.push({ start: d.getUint32(rec + 104 + 8 * i), count: d.getUint32(rec + 108 + 8 * i) });
      }
      if (type === 1 || type === 2) records.push({ n, type, at: rec + 32, parent: d.getUint32(off + 2), id: d.getUint32(rec + 8), key: off });
      if (type === 1) {
        let name = '';
        for (let i = 0, len = d.getUint16(off + 6); i < len; i++) name += String.fromCharCode(d.getUint16(off + 8 + 2 * i));
        folders.set(d.getUint32(rec + 8), { parent: d.getUint32(off + 2), name });
      }
    }
    n = next;
  }
  // the root folder (ID 2) decides whose files these are
  const rootNode = records.find((x) => x.id === 2 && x.parent === 1);
  if (!rootNode) throw new Error('no root folder record');
  const rn = be(readNode(rootNode.n, nodeSize));
  const uid = from ? from.uid : rn.getUint32(rootNode.at), gid = from ? from.gid : rn.getUint32(rootNode.at + 4);
  let changed = 0;
  const byNode = new Map();
  for (const x of records) (byNode.get(x.n) ?? byNode.set(x.n, []).get(x.n)).push(x);
  if (uid !== 0 || gid !== 0) {
    for (const [n, xs] of byNode) {
      const node = readNode(n, nodeSize), d = be(node);
      let dirty = false;
      for (const x of xs) {
        if (uid !== 0 && d.getUint32(x.at) === uid) { d.setUint32(x.at, 0); dirty = true; changed++; }
        if (gid !== 0 && d.getUint32(x.at + 4) === gid) { d.setUint32(x.at + 4, 0); dirty = true; }
      }
      if (dirty) writeNode(n, nodeSize, node);
    }
  }
  const owners = ownersFork ? applyOwners() : 0;
  return { records: records.length, changed, uid, gid, found, owners };

  function applyOwners() {
    let text = '', left = ownersFork.size;
    for (const { start, count } of ownersFork.extents) {
      if (left <= 0 || !count) break;
      const u8 = new Uint8Array(Math.min(left, count * blockSize));
      const raw = new Uint8Array(count * blockSize);   // whole blocks, as every other read here
      vol.read(raw, start * blockSize);
      u8.set(raw.subarray(0, u8.length));
      text += new TextDecoder().decode(u8);
      left -= u8.length;
    }
    if (left > 0) throw new Error(`${OWNERS_FILE}: in more than 8 extents`);
    const byKey = new Map();   // "parent/name" -> folder id
    for (const [id, f] of folders) byKey.set(`${f.parent}/${f.name}`, id);
    const children = new Map();
    for (const x of records) (children.get(x.parent) ?? children.set(x.parent, []).get(x.parent)).push(x);
    const set = new Map();     // record -> { uid, gid, mode }
    const nameOf = (x) => {
      const d = be(readNode(x.n, nodeSize));
      let name = '';
      for (let i = 0, len = d.getUint16(x.key + 6); i < len; i++) name += String.fromCharCode(d.getUint16(x.key + 8 + 2 * i));
      return name;
    };
    for (const line of text.split('\n')) {
      const m = /^(\d+) (\d+) ([0-7]{3,4}|-) (R|-) (\/.+)$/.exec(line);
      if (!m) { if (line.trim() && !line.startsWith('#')) throw new Error(`${OWNERS_FILE}: cannot read "${line}"`); continue; }
      const who = { uid: Number(m[1]), gid: Number(m[2]) };
      let id = 2, parent = 2;
      const names = m[5].split('/').filter(Boolean);
      for (const name of names) { parent = id; id = byKey.get(`${id}/${name}`); if (id === undefined) { if (name !== names.at(-1)) parent = undefined; break; } }
      if (id === undefined && parent !== undefined) {   // the last name is no folder: a file?
        const file = (children.get(parent) ?? []).find((x) => x.type === 2 && nameOf(x) === names.at(-1));
        if (file) set.set(file, { ...who, mode: m[3] === '-' ? null : parseInt(m[3], 8) });
      }
      if (id === undefined || id === 2) continue;   // not on this image
      const self = records.find((x) => x.type === 1 && x.id === id);
      set.set(self, { ...who, mode: m[3] === '-' ? null : parseInt(m[3], 8) });
      if (m[4] === 'R') for (const todo = [id]; todo.length;) for (const x of children.get(todo.pop()) ?? []) { set.set(x, { ...who, mode: null }); if (x.type === 1) todo.push(x.id); }
    }
    const nodes = new Map();
    for (const [x, o] of set) (nodes.get(x.n) ?? nodes.set(x.n, []).get(x.n)).push([x, o]);
    for (const [n, xs] of nodes) {
      const node = readNode(n, nodeSize), d = be(node);
      for (const [x, o] of xs) {
        d.setUint32(x.at, o.uid); d.setUint32(x.at + 4, o.gid);
        // BSDInfo: owner, group, admin flags, owner flags, fileMode (type bits kept)
        if (o.mode !== null) d.setUint16(x.at + 10, ((d.getUint16(x.at + 10) & 0xf000) || (x.type === 1 ? 0x4000 : 0x8000)) | o.mode);
      }
      writeNode(n, nodeSize, node);
    }
    return set.size;
  }
}

// The quick look the page takes at a disk before every boot, instead of
// walking the whole catalog (thousands of reads: ~30 s over HTTP): the root
// folder's owner (0/0 once hfsRootOwn ran, so nothing is left to convert) and
// whether `path` (names from the root folder) exists, by B-tree descent: a
// few node reads per path component. Returns null when it cannot tell (an
// unusual volume): the caller then takes the full walk.
export function hfsQuick(vol, path) {
  const vh = new Uint8Array(512);
  vol.read(vh, 1024);
  const h = be(vh);
  const sig = h.getUint16(0);
  if (sig !== 0x482b && sig !== 0x4858) return null;
  const blockSize = h.getUint32(40);
  const extents = [];
  let covered = 0;
  for (let i = 0; i < 8; i++) {
    const start = h.getUint32(0x110 + 16 + i * 8), count = h.getUint32(0x110 + 20 + i * 8);
    if (count) { extents.push({ start, count, fileBlock: covered }); covered += count; }
  }
  if (covered < h.getUint32(0x110 + 12)) return null;
  const catPos = (off) => {
    const fb = Math.floor(off / blockSize);
    const e = extents.find((x) => fb >= x.fileBlock && fb < x.fileBlock + x.count);
    return (e.start + fb - e.fileBlock) * blockSize + (off % blockSize);
  };
  const head = new Uint8Array(512);
  vol.read(head, catPos(0));
  const hd = be(head);
  const nodeSize = hd.getUint16(32), rootNode = hd.getUint32(16), firstLeaf = hd.getUint32(24);
  const binary = hd.getUint8(51) === 0xbc;   // HFSX case-sensitive: names compare as UTF-16 code units
  const readNode = (n) => {
    const u8 = new Uint8Array(nodeSize);
    for (let o = 0; o < nodeSize; o += Math.min(blockSize, nodeSize)) vol.read(u8.subarray(o, Math.min(nodeSize, o + blockSize)), catPos(n * nodeSize + o));
    return u8;
  };
  const fold = (c) => (!binary && c >= 65 && c <= 90 ? c + 32 : c);
  // compare a record key at `off` of node `d` with (parent, name)
  const cmp = (d, off, parent, name) => {
    const p = d.getUint32(off + 2);
    if (p !== parent) return p < parent ? -1 : 1;
    const len = d.getUint16(off + 6);
    for (let i = 0; i < Math.min(len, name.length); i++) {
      const a = fold(d.getUint16(off + 8 + 2 * i)), b = fold(name.charCodeAt(i));
      if (a !== b) return a < b ? -1 : 1;
    }
    return len === name.length ? 0 : len < name.length ? -1 : 1;
  };
  // the leaf record of (parent, name): { type, id } or null
  const lookup = (parent, name) => {
    let n = rootNode;
    for (let depth = 0; n && depth < 16; depth++) {
      const d = be(readNode(n)), kind = d.getInt8(8), num = d.getUint16(10);
      if (kind === -1) {
        for (let r = 0; r < num; r++) {
          const off = d.getUint16(nodeSize - 2 * (r + 1));
          if (cmp(d, off, parent, name) === 0) { const rec = off + 2 + d.getUint16(off); return { type: d.getInt16(rec), id: d.getUint32(rec + 8) }; }
        }
        return null;
      }
      if (kind !== 0) return undefined;
      let child = 0;
      for (let r = 0; r < num; r++) {
        const off = d.getUint16(nodeSize - 2 * (r + 1));
        if (cmp(d, off, parent, name) > 0) break;
        child = d.getUint32(off + 2 + d.getUint16(off));
      }
      if (!child) return null;
      n = child;
    }
    return undefined;
  };
  // the root folder: key (1, volume name), the first leaf's first folder record
  const d = be(readNode(firstLeaf));
  let uid = -1, gid = -1;
  for (let r = 0; r < d.getUint16(10); r++) {
    const off = d.getUint16(nodeSize - 2 * (r + 1)), rec = off + 2 + d.getUint16(off);
    if (d.getUint32(off + 2) === 1 && d.getInt16(rec) === 1 && d.getUint32(rec + 8) === 2) { uid = d.getUint32(rec + 32); gid = d.getUint32(rec + 36); break; }
  }
  if (uid < 0) return null;
  let parent = 2, found = true;
  for (let i = 0; i < path.length; i++) {
    const x = lookup(parent, path[i]);
    if (x === undefined) return null;
    if (!x || (i < path.length - 1 && x.type !== 1)) { found = false; break; }
    parent = x.id;
  }
  return { rootOwned: uid === 0 && gid === 0, found, exact: binary };
}
