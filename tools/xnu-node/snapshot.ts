// Machine snapshots for the Node runner (run.ts --snapshot-save / --snapshot-load): boot once, resume in seconds.
// What is saved is host/kernel.ts capture(): linear memory (only its non-zero 64 KiB chunks, zstd), the fiber to run next, the
// system registers and the clock, kwemu's JIT modules; plus `extra` (run.ts: the console tail, the TCP connections) and `stamp`
// (the kernel, kwemu, host code and machine it belongs to; compared field by field on load).
//
// The disk and the memory must be of one moment (the kernel's buffer cache and the mounted file system are in memory):
//   clone   (default): FILE.<id>.disk, an APFS clone (cp -c) of the image, beside FILE; a load clones it onto --disk. Reusable (tests).
//   inplace: the image itself, as it was left. FILE holds its stamp (inode, size, mtime, ctime, a hash of the parts every mount
//            writes: the HFS+ volume header and journal); any other disk is refused, and a load deletes FILE
//            before the guest runs (once only: the first write makes it stale). A crash after that is a normal boot.
//
// One file, written beside and renamed, so a kill at any point leaves the old snapshot, the new one, or none. Its layout and the
// checks are host/snapfile.ts (shared with the page); here: zstd parts, sha256, files, the disk clone.
// It is written as it is made, a part at a time (at most 8 MiB of memory, or one texture): nothing of the machine's size is copied.
// Of the memory only pages that have ever been touched are looked at (touched.ts): the others are zero, and reading them would make them resident.
// openSnapshot() checks everything (hash, stamp, disk) before anything is changed; a problem is { refused: why }.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { stampMismatch } from '../../host/snapshot.ts';
import * as sf from '../../host/snapfile.ts';
import { hfsVolume } from '../../host/kernel.ts';
import { touchedPages } from './touched.ts';

const MAGIC = sf.MAGIC;
const zopts = { params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 } };
const codec = { name: 'zstd', sync: true, compress: (b) => zlib.zstdCompressSync(b, zopts), decompress: (b) => zlib.zstdDecompressSync(b) };
const hash = { name: 'sha256', create: () => crypto.createHash('sha256') };
export const fileHash = (buf) => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);

function writeAll(fd, buf) { for (let at = 0; at < buf.length;) at += fs.writeSync(fd, buf, at, buf.length - at); }
function readAt(fd, len, pos) {
  const b = Buffer.alloc(len);
  for (let at = 0; at < len;) {
    const n = fs.readSync(fd, b, at, len - at, pos + at);
    if (n <= 0) throw new Error('the file ends early');
    at += n;
  }
  return b;
}
function syncPath(p) { const fd = fs.openSync(p, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
const cloneCopy = (src: string, dst: string) => execFileSync('cp', [process.platform === 'darwin' ? '-c' : '--reflink=auto', src, dst]);
const dirOf = (file) => path.dirname(path.resolve(file));
const diskName = (file, id) => `${file}.${id}.disk`;

// the host code a fiber's saved state and the meta depend on
export function hostHash() {
  const h = crypto.createHash('sha256');
  for (const f of ['../../host/kernel.ts', '../../host/sysregs.ts', '../../host/wasmsig.ts', '../../host/gpu.ts', '../../host/gpustate.ts', '../../host/formats.ts', '../../host/planes.ts', '../../host/snapshot.ts', '../../host/snapfile.ts', '../../host/smp/smp.ts', '../../host/smp/layout.ts', '../../host/smp/clock.ts', '../../host/smp/kernel-cpu.ts', './snapshot.ts', './touched.ts', './touched.c']) h.update(fs.readFileSync(new URL(f, import.meta.url)));
  return h.digest('hex').slice(0, 16);
}

// the parts of an image that a mount writes: the partition table's MiB, and the HFS+ volume's first 32 MiB (volume header, allocation
// file, journal) and last MiB (alternate header)
export function diskStamp(file) {
  const st = fs.statSync(file, { bigint: true }), size = Number(st.size), h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const raw = { size, ro: true, read: (u8, pos) => fs.readSync(fd, u8, 0, u8.length, pos), write: () => 0 };
    const vol = hfsVolume(raw, file, () => {}), b = Buffer.alloc(1 << 20);
    const add = (dev, pos) => { const u8 = b.subarray(0, Math.max(0, Math.min(b.length, dev.size - pos))); if (u8.length && dev.read(u8, pos) !== u8.length) throw new Error('the disk ends early'); h.update(u8); };
    add(raw, 0);
    for (let pos = 0; pos < Math.min(vol.size, 32 << 20); pos += 1 << 20) add(vol, pos);
    add(vol, Math.max(0, vol.size - (1 << 20)));
  } finally { fs.closeSync(fd); }
  return { ino: String(st.ino), size: String(size), mtime: String(st.mtimeNs), ctime: String(st.ctimeNs), head: h.digest('hex').slice(0, 32) };
}

// a memory's 16 KiB pages that are not zero: [offset, length] runs (host/snapfile.ts), looking only at pages ever touched where the OS says
export const nonzeroRuns = (u8, touched = touchedPages(u8.buffer)) => sf.nonzeroRuns(u8, touched);
export const memoryHash = (u8, runs = nonzeroRuns(u8)) => sf.memoryHash(u8, hash, runs);

// state: { meta, memory: Uint8Array, jit, gpu (host/gpustate.ts), planes }; diskFile: the image the kernel runs on (no writes may follow before
// the exit, inplace). The guest stands still until it resolves. -> { ms, raw, packed, runs, gpuMs, id }
export async function saveSnapshot(file, state, opts) {
  const g = saving(file, state, opts);
  for (let r = g.next(); ;) {
    if (r.done) return r.value;
    let v;
    try { v = await r.value; } catch (e) { r = g.throw(e); continue; }
    r = g.next(v);
  }
}
// The same, done before it returns: for a state without the host GPU's textures (those are read back asynchronously). The kernel's
// synchronous fiber loop (no network, no GPU) does not wait for a Promise: its guest runs on, and nothing after an await would happen.
export function saveSnapshotSync(file, state, opts) {
  const g = saving(file, state, opts);
  let r = g.next();
  while (!r.done && !(r.value && typeof r.value.then === 'function')) r = g.next(r.value);
  if (!r.done) g.throw(new Error('the host GPU\'s state is read back asynchronously: saveSnapshot()'));
  return r.value;
}
// the save, as a generator: it yields a Promise where it must wait (a texture read back) and is given what it resolved to
function* saving(file, state, { diskFile = null, diskMode = 'clone', stamp = {}, extra = {} } = {}) {
  const t0 = performance.now(), id = crypto.randomBytes(6).toString('hex');
  const tmp = `${file}.${id}.part`, fd = fs.openSync(tmp, 'w');
  try {
    let disk = null;
    if (diskFile && diskMode === 'inplace') { syncPath(diskFile); disk = { mode: 'inplace', ...diskStamp(diskFile) }; }
    else if (diskFile) {
      syncPath(diskFile);
      const d = diskName(file, id);
      cloneCopy(diskFile, d);
      syncPath(d);
      disk = { mode: 'clone', ...diskStamp(d) };
    }
    const r = yield* sf.writeSnapshot(state, { codec, hash, out: (b) => writeAll(fd, b), id, stamp, extra, disk, touched: touchedPages(state.memory.buffer) });
    fs.fsyncSync(fd); fs.closeSync(fd);
    fs.renameSync(tmp, file);   // the commit
    syncPath(dirOf(file));
    sweep(file, id);
    return { ms: performance.now() - t0, ...r, id };
  } catch (e) {   // nothing of it stays
    try { fs.closeSync(fd); } catch {}
    fs.rmSync(tmp, { force: true }); fs.rmSync(diskName(file, id), { force: true });
    throw e;
  }
}

// what interrupted or older saves left beside FILE (keep: the id FILE names now)
function sweep(file, keep) {
  const dir = dirOf(file), base = path.basename(file), re = /^\.([0-9a-f]{12})\.(part|disk)$/;
  for (const f of fs.readdirSync(dir)) {
    const m = f.startsWith(base) && re.exec(f.slice(base.length));
    if (m && !(m[1] === keep && m[2] === 'disk')) fs.rmSync(path.join(dir, f), { force: true });
  }
}

// { meta, file } of a snapshot that may be resumed here and now, or { refused: why }; changes nothing.
// stamp: this machine's; diskFile: the image it would run on (inplace: it must be the saved one, untouched).
export function openSnapshot(file, { stamp, diskFile = null }) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return { refused: 'no snapshot' }; }
  try {
    const r = sf.checkSnapshot(fdSource(fd), { codec, hash, stamp, disk(meta) {
      if (!!meta.disk !== !!diskFile) return meta.disk ? 'it needs its disk' : 'it was saved without a disk';
      if (meta.disk) {
        const { mode, ...saved } = meta.disk, at = mode === 'clone' ? diskName(file, meta.id) : diskFile;
        if (!fs.existsSync(at)) return `its disk ${at} is gone`;
        const d = stampMismatch(saved, diskStamp(at));
        if (d) return `the disk changed after it was saved (${d})`;
      }
      return null;
    } });
    return r.refused ? r : { meta: r.meta, file };
  } finally { fs.closeSync(fd); }
}
const fdSource = (fd) => ({ size: fs.fstatSync(fd).size, read: (len, pos) => readAt(fd, len, pos) });
const withFile = (file, f) => { const fd = fs.openSync(file, 'r'); try { return f(fdSource(fd)); } finally { fs.closeSync(fd); } };

// Commits to a snapshot openSnapshot() returned, after its memory has been read back and before the guest runs:
// clone: its disk onto diskFile (instant); inplace: the disk is looked at again, and the snapshot is deleted, durably
export function takeSnapshot({ meta, file }, diskFile) {
  if (meta.disk?.mode === 'inplace') {
    const { mode, ...saved } = meta.disk, d = stampMismatch(saved, diskStamp(diskFile));
    if (d) throw new Error(`the disk changed while the snapshot was read (${d})`);
  }
  if (meta.disk?.mode === 'clone') {
    if (fs.existsSync(diskFile) && fs.realpathSync(diskFile) === fs.realpathSync(diskName(file, meta.id))) throw new Error('--disk is the snapshot\'s own disk');
    fs.rmSync(diskFile, { force: true });
    cloneCopy(diskName(file, meta.id), diskFile);
  } else if (meta.disk) {
    fs.rmSync(file);
    syncPath(dirOf(file));
  }
}

// the display's planes (host/planes.ts) in the header: their images are a cursor's, some KiB
export const readSnapshotPlanes = ({ meta }) => sf.planesFromJson(meta);
// the host GPU's state, for gpu.load() (blob(i): read when it is wanted), or null; close() it
export function readSnapshotGpu({ meta, file }) {
  if (!meta.gpu) return null;
  const fd = fs.openSync(file, 'r'), g = sf.readGpu(fdSource(fd), meta, { codec });
  return { ...g, close: () => fs.closeSync(fd) };
}
// the saved JIT modules ([slot, bytes] pairs), or null
export const readSnapshotJit = ({ meta, file }) => (meta.jit ? withFile(file, (src) => sf.readJit(src, meta, { codec })) : null);
// for createKernel().restore(meta, writeMemory): the memory, then what it holds is compared with the saved one's hash
export function snapshotWriter({ meta, file }) {
  return (u8) => withFile(file, (src) => sf.memoryWriter(src, meta, { codec, hash })(u8));
}
export const savedBytes = sf.savedBytes;
