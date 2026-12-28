// SPDX-License-Identifier: GPL-2.0-or-later
// Where the whole-function compile keeps what it learned between visits (host/aot-worker.ts): files named by the shared cache's UUID.
// A browser (Worker): the origin's private file system (OPFS), directory "xnu-aot". Node: the directory XNU_AOT_DIR; none without it.
// get(name) -> Uint8Array | null; put(name, bytes); remove(name); usage() -> bytes in all files; list() -> [{name, size, mtime}]. Each file is gzip: see gz/ungz.
const NODE = typeof globalThis.process?.versions?.node === 'string' && typeof globalThis.WorkerGlobalScope === 'undefined';

async function pipe(bytes, stream) {
  const r = new Response(new Blob([bytes]).stream().pipeThrough(stream));
  return new Uint8Array(await r.arrayBuffer());
}
export const gz = (bytes) => pipe(bytes, new CompressionStream('gzip'));
export const ungz = (bytes) => pipe(bytes, new DecompressionStream('gzip'));

export async function openStore(env: Record<string, any> = {}) {
  if (NODE) {
    const dir = env.XNU_AOT_DIR;
    if (!dir) return null;
    const fs = await import('node:fs'), path = await import('node:path');
    fs.mkdirSync(dir, { recursive: true });
    return {
      kind: 'dir',
      async get(name) { try { return new Uint8Array(fs.readFileSync(path.join(dir, name))); } catch { return null; } },
      async put(name, bytes) { const f = path.join(dir, name); fs.writeFileSync(f + '.tmp', bytes); fs.renameSync(f + '.tmp', f); },
      async remove(name) { try { fs.unlinkSync(path.join(dir, name)); } catch {} },
      async usage() { return fs.readdirSync(dir).reduce((n, f) => n + fs.statSync(path.join(dir, f)).size, 0); },
      async list() { return fs.readdirSync(dir).filter((f) => !f.endsWith('.tmp')).map((f) => { const st = fs.statSync(path.join(dir, f)); return { name: f, size: st.size, mtime: st.mtimeMs }; }); },
    };
  }
  let root;
  try { root = await (await navigator.storage.getDirectory()).getDirectoryHandle('xnu-aot', { create: true }); } catch { return null; }
  return {
    kind: 'opfs',
    async get(name) { try { const h = await root.getFileHandle(name); return new Uint8Array(await (await h.getFile()).arrayBuffer()); } catch { return null; } },
    async put(name, bytes) {
      // a temporary name, then moved over: a visit that ends in the middle of a write leaves the old file
      const tmp = name + '.tmp';
      const h = await root.getFileHandle(tmp, { create: true });
      const w = await h.createWritable(); await w.write(bytes); await w.close();
      if (typeof h.move === 'function') await h.move(root, name);
      else { const f = await root.getFileHandle(name, { create: true }); const w2 = await f.createWritable(); await w2.write(bytes); await w2.close(); await root.removeEntry(tmp).catch(() => {}); }
    },
    async remove(name) { try { await root.removeEntry(name); } catch {} },
    async usage() { let n = 0; for await (const [, h] of root.entries()) if (h.kind === 'file') n += (await h.getFile()).size; return n; },
    async list() { const r = []; for await (const [name, h] of root.entries()) if (h.kind === 'file' && !name.endsWith('.tmp')) { const f = await h.getFile(); r.push({ name, size: f.size, mtime: f.lastModified }); } return r; },
  };
}
