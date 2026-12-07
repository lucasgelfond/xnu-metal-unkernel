// Machine snapshots in the page's Worker: save the whole running machine into OPFS, resume it after a reload (web/worker.mjs).
// The container is host/snapfile.mjs (shared with Node); here: gzip parts (CompressionStream), the fast checksum (host/fasthash.mjs),
// the file in OPFS (FileSystemSyncAccessHandle), and the stamp that says which machine a file belongs to.
//
// Memory: every 16 KiB page that is not zero (no kernel-side list of the pages in use: the whole memory is looked at).
// The disk: web/lazydisk.mjs's OPFS overlay is sealed at the save (a block written after it goes to a new slot), and the stamp names the
// seal; a resume cuts the overlay back to it. A snapshot is refused when its disk, the kernel build, the host code, the browser's GPU
// or the boot options are not the saved ones; nothing is changed before every check has passed.
import { fastHash } from '../host/fasthash.mjs';
import { writeSnapshot, checkSnapshot, memoryWriter, readJit, readGpu, savedBytes, planesFromJson, drive } from '../host/snapfile.mjs';

export const FILE = 'machine.snap';
export { savedBytes, planesFromJson, memoryWriter, readJit, readGpu };

async function through(u8, Stream) {
  const s = new Stream('gzip'), w = s.writable.getWriter();
  const fed = (async () => { await w.write(u8); await w.close(); })();
  const out = new Uint8Array(await new Response(s.readable).arrayBuffer());
  await fed;
  return out;
}
export const codec = { name: 'gzip', sync: false, compress: (u8) => through(u8, CompressionStream), decompress: (u8) => through(u8, DecompressionStream) };
export const hash = { name: 'fast256', create: fastHash };

const sha = async (u8) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', u8)), (x) => x.toString(16).padStart(2, '0')).join('').slice(0, 16);

// the host code a saved fiber's state and the header depend on (what the Worker imports), by content
const CODE = ['host/kernel.mjs', 'host/sysregs.mjs', 'host/wasmsig.mjs', 'host/gpu.mjs', 'host/gpustate.mjs', 'host/formats.mjs', 'host/planes.mjs', 'host/snapshot.mjs', 'host/snapfile.mjs', 'host/fasthash.mjs',
  'web/worker.mjs', 'web/snapshot.mjs', 'web/lazydisk.mjs', 'web/gpu-worker.mjs',
  // several CPUs: what the other CPUs' Workers and the stop/park protocol are made of
  'host/smp/smp.mjs', 'host/smp/layout.mjs', 'host/smp/clock.mjs', 'host/smp/rpc.mjs', 'host/smp/kernel-cpu.mjs', 'host/smp/gpu-channel.mjs'];
export async function codeHash() {
  const parts = await Promise.all(CODE.map(async (f) => sha(new Uint8Array(await (await fetch(new URL('../' + f, import.meta.url))).arrayBuffer()))));
  return sha(new TextEncoder().encode(parts.join()));
}

const IGNORED_ENV = new Set(['XNU_TIMEOUT', 'XNU_STATS_MS', 'XNU_YIELD']);
// what a saved machine belongs to
export async function machineStamp({ kernel, kwemu, env, wisp, gpu, adapter, disk, mode, smp = null }) {
  return {
    // several CPUs: how many, and the build of the other CPUs' modules (a machine saved with another count or build is not resumed)
    cpus: smp?.ncpus ?? 0, smpBuild: smp?.others ? `${await sha(smp.others.kernel)}+${await sha(smp.others.kwemu)}` : null,
    kind: 'page', kernel: await sha(kernel), kwemu: kwemu ? await sha(kwemu) : null, code: await codeHash(),
    env: await sha(new TextEncoder().encode(JSON.stringify(Object.entries(env).filter(([k]) => !IGNORED_ENV.has(k)).sort()))),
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

// Write the machine (state from kernel.requestSnapshot) into OPFS: tmp file, then it replaces FILE. -> { ms, raw, packed, runs, bytes, gpuMs }
export async function saveMachine(state, { stamp, extra, disk }) {
  const t0 = performance.now(), id = Array.from(crypto.getRandomValues(new Uint8Array(6)), (x) => x.toString(16).padStart(2, '0')).join('');
  const tmp = `${FILE}.${id}.part`, dir = await navigator.storage.getDirectory(), h = await openFile(tmp, true);
  let at = 0, closed = false;
  try {
    h.truncate(0);
    const out = (b) => { for (let w = 0; w < b.length;) { const n = h.write(b.subarray(w), { at: at + w }); if (!n) throw new Error('OPFS wrote nothing (is the disk full?)'); w += n; } at += b.length; };
    const r = await drive(writeSnapshot(state, { codec, hash, out, id, stamp, extra, disk }));
    h.flush(); h.close(); closed = true;
    await dir.removeEntry(FILE).catch(() => {});
    await (await dir.getFileHandle(tmp)).move(FILE);
    return { ...r, bytes: at, ms: performance.now() - t0, id };
  } catch (e) {
    if (!closed) try { h.close(); } catch {}
    await dir.removeEntry(tmp).catch(() => {});
    throw e;
  }
}

// { meta, src, sum, verify, close } of the saved machine if it may be resumed here and now, or { refused: why }; changes nothing.
// Validates header/stamp/disk upfront without scanning the ~1 GB file twice; caller feeds each streamed part to onRead and calls verify() before booting.
export async function openMachine({ stamp, disk }) {
  let h;
  try { h = await openFile(FILE, false); } catch (e) { return { refused: e.name === 'NotFoundError' ? 'no snapshot' : `cannot open it: ${e.message}` }; }
  const src = asSource(h), r = checkSnapshot(src, { codec, hash, stamp, disk: (meta) => (meta.disk ? disk(meta.disk) : 'it was saved without a disk'), skipBodyHash: true });
  if (r.refused) { h.close(); return r; }
  const sum = hash.create();
  sum.update(r.magicBytes);
  const verify = () => {
    sum.update(r.headerBytes); sum.update(r.lenBytes);
    const got = sum.digest();
    for (let i = 0; i < r.expectedSum.length; i++) if (got[i] !== r.expectedSum[i]) throw new Error('damaged (its checksum differs)');
  };
  return { meta: r.meta, src, onRead: (b) => sum.update(b), verify, close: () => h.close() };
}
export async function removeMachine() { const dir = await navigator.storage.getDirectory(); await dir.removeEntry(FILE).catch(() => {}); }
