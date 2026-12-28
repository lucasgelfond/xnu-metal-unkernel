// A host GPU (Dawn) driven by protocol commands, for tests/gpu: memory, an arena per process, command encoding.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createGpu } from '../../host/gpu.ts';
import { checkModule } from '../../gpu/metal2webgpu/airwgsl-js/source-id.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
export const root = path.join(here, '..', '..');
const { create, globals } = createRequire(path.resolve(process.env.XNU_WEBGPU_PKG ?? path.join(root, 'work/gpu-node/node_modules')) + '/')('webgpu');
Object.assign(globalThis, globals);
export const airwgsl = () => checkModule(process.env.XNU_AIRWGSL ?? path.join(root, 'work/m2w/target-js/wasm32-unknown-unknown/release/airwgsl_js.wasm'));
export const u64 = (x) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(x)); return b; };
export const f64 = (x) => { const b = Buffer.alloc(8); b.writeDoubleLE(x); return b; };
export const str = (s) => { const b = Buffer.from(s); return Buffer.concat([u64(b.length), b, Buffer.alloc((8 - b.length % 8) % 8)]); };
export const encode = (cmds) => Buffer.concat(cmds.map(([op, ...f]) => { const body = Buffer.concat(f.map((x) => (Buffer.isBuffer(x) ? x : u64(x)))), h = Buffer.alloc(8); h.writeUInt32LE(op, 0); h.writeUInt32LE(8 + body.length, 4); return Buffer.concat([h, body]); }));
let metallibs = null;
export function metallib(src) {   // of MSL, by the Mac's compiler
  metallibs ??= fs.mkdtempSync(path.join(os.tmpdir(), 'metallib-'));
  const tool = path.join(metallibs, 'msl2metallib'), out = path.join(metallibs, path.basename(src) + '.metallib');
  if (!fs.existsSync(tool)) execFileSync('clang', ['-fobjc-arc', '-O1', '-framework', 'Foundation', '-o', tool, path.join(root, 'gpu/metal2webgpu/tools/msl2metallib.m')], { stdio: ['ignore', 'inherit', 'ignore'] });
  execFileSync(tool, [src, out]);
  return fs.readFileSync(out);
}
// owned: all of memory belongs to the tests' processes, as a surface does (memory.test.ts says itself what is whose)
export async function host({ env = {}, cache = null, shaders = true, owned = true } = {}) {
  const mem = new ArrayBuffer(128 << 20), dv = new DataView(mem), u8 = new Uint8Array(mem), logs = [];
  let heap = 16 << 20, seq = 0n;
  const alloc = (n) => { const p = heap; heap += Math.ceil(n / 256) * 256; return p; };
  const put = (b) => { const p = alloc(b.length); u8.set(b, p); return p; };
  const g = await createGpu({ gpu: create([]), memory: () => mem, airwgsl: shaders ? airwgsl() : null, log: (s) => { logs.push(s); }, env: { ...process.env, ...env }, cache });
  if (owned) g.submit(0n, BigInt(mem.byteLength), 0n, 1n);
  let ids = 100;
  // a process: its arena; run(...commands) is one batch, waited for; problems(): what the host said since the last call
  const process_ = (at = 1 << 20, name = null) => {
    dv.setUint32(at, 0x4757324d, true); dv.setUint32(at + 4, 1, true);
    const run = async (...cmds) => { const b = encode(cmds); g.submit(BigInt(put(b)), BigInt(b.length), BigInt(at), ++seq); await g.idle(); await g.device.queue.onSubmittedWorkDone(); await new Promise((r) => setTimeout(r, 5)); };
    let said = logs.length;
    const problems = () => { const l = logs.slice(said).filter((x) => !/host GPU|host arithmetic|\[gpu\] process/.test(x)); said = logs.length; return l; };
    const none = [0, 0, 0, 0, 1, 0, 1, 0, 15];
    return { run, problems, hello: () => run([15, 0, str(name ?? 'test')]),
      pipeline: (id, vs, fs_, fmt = 125, blend = null) => [12, id, vs, fs_, 1, ...(blend ?? [fmt, 0, 0, 0, 1, 0, 1, 0, 15]), ...Array(7).fill(none).flat(), 0, 0, 1, 0, 0],
      begin: (t, load = 2, clear = [0, 0, 0, 0], level = 0, slice = 0) => [20, 1, t, level, slice, load, 1, ...clear.map(f64), 0, 0, 0, f64(1)] };
  };
  return { g, mem, dv, u8, logs, alloc, put, id: () => ids++, process: process_, drops: () => g.drops().byKind as Record<string, any> };
}
export const done = (test) => test.after(() => { if (metallibs) fs.rmSync(metallibs, { recursive: true, force: true }); setTimeout(() => process.exit(process.exitCode ?? 0), 50); });   // Dawn's instance keeps the process alive
