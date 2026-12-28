// host/gpu.ts without a guest: the metalprobe's operations (blit fill, render
// clear + readback, a compute kernel from a real metallib) encoded as the guest
// library would (gpu/metal2webgpu/guest/m2w_proto.h), replayed on this host's
// WebGPU (Dawn's `webgpu` package under Node), results checked.
//   node tests/gpu/replay.test.ts WEBGPU_PKG_DIR AIRWGSL_WASM ADD1_METALLIB
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createGpu } from '../../host/gpu.ts';
import { checkModule } from '../../gpu/metal2webgpu/airwgsl-js/source-id.ts';

const [pkgDir, awPath, libPath] = process.argv.slice(2);
const { create, globals } = createRequire(path.resolve(pkgDir) + '/')('webgpu');
Object.assign(globalThis, globals);
const mem = new ArrayBuffer(64 << 20);
const ARENA = 1 << 20, ARENA_SIZE = 16 << 20;
const dv = new DataView(mem), u8 = new Uint8Array(mem);
dv.setUint32(ARENA, 0x4757324d, true); dv.setUint32(ARENA + 4, 1, true);
let heap = ARENA + 4096;
const alloc = (n) => { const p = heap; heap += Math.ceil(n / 256) * 256; return p; };
const g = await createGpu({ gpu: create([]), memory: () => mem, airwgsl: checkModule(awPath), log: ((s) => console.log(s)) as any, env: process.env });
g.submit(0n, BigInt(mem.byteLength), 0n, 1n);   // all of memory is the test's, as a surface is (host/gpu.ts memoryRange)

const F = (f) => ({ f });
class Enc {
  b: any[];
  constructor() { this.b = []; }
  cmd(op, ...f) { this.b.push({ op, f }); return this; }
  bytes() {
    const parts = this.b.map(({ op, f }) => {
      const words = []; const extra = [];
      for (const x of f) {
        if (x instanceof Uint8Array) { words.push(BigInt(x.length)); const pad = new Uint8Array(Math.ceil(x.length / 8) * 8); pad.set(x); extra.push([words.length, pad]); words.push(null); }
        else words.push(x && typeof x === 'object' && 'f' in x ? 'f' + x.f : BigInt(x));
      }
      const chunks = [];
      for (const w of words) {
        if (w === null) chunks.push(extra.shift()[1]);
        else if (typeof w === 'string') { const t = new DataView(new ArrayBuffer(8)); t.setFloat64(0, Number(w.slice(1)), true); chunks.push(new Uint8Array(t.buffer)); }
        else { const t = new DataView(new ArrayBuffer(8)); t.setBigUint64(0, BigInt.asUintN(64, w), true); chunks.push(new Uint8Array(t.buffer)); }
      }
      const body = chunks.reduce((a, c) => a + c.length, 0);
      const out = new Uint8Array(8 + body); const h = new DataView(out.buffer); h.setUint32(0, op, true); h.setUint32(4, 8 + body, true);
      let at = 8; for (const c of chunks) { out.set(c, at); at += c.length; }
      return out;
    });
    const n = parts.reduce((a, c) => a + c.length, 0), out = new Uint8Array(n); let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  }
}
let seq = 0n;
async function run(e) {
  const b = e.bytes(), p = alloc(b.length); u8.set(b, p);
  const t0 = performance.now();
  g.submit(BigInt(p), BigInt(b.length), BigInt(ARENA), ++seq); await g.idle();
  if (dv.getBigUint64(ARENA + 16, true) !== seq) throw new Error('batch not done');
  if (dv.getBigUint64(ARENA + 24, true)) throw new Error('host error: ' + new TextDecoder().decode(u8.subarray(ARENA + 64, u8.indexOf(0, ARENA + 64))));
  return performance.now() - t0;
}
const check = (name, ok, detail) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ': ' + detail : ''}`); if (!ok) process.exitCode = 1; };

// 1. blit fill
const N = 1024, B1 = alloc(N * 4);
let ms = await run(new Enc().cmd(1, 1, N * 4, B1).cmd(50, 1, 0, N * 4, 1));
check('blit fill', u8.subarray(B1, B1 + N * 4).every((x) => x === 1), `${ms.toFixed(1)} ms`);
// 2. render pass clear, texture read (64x64 BGRA8Unorm, MTLLoadActionClear, read pixel 10,10)
const RB = alloc(4);
ms = await run(new Enc().cmd(3, 2, 2, 80, 64, 64, 1, 1, 1, 1, 5, 0, 0)
  .cmd(20, 1, 2, 0, 0, 2, 1, F(1), F(0.5), F(0), F(1), 0, 0, 0, F(1)).cmd(30)
  .cmd(7, 2, 10, 10, 0, 1, 1, 1, 0, 0, 4, 0, RB));
const px = dv.getUint32(RB, true);
check('render clear', px === 0xffff8000, `0x${px.toString(16)} ${ms.toFixed(1)} ms`);
// 3. compute: add1 (from a metallib the system's Metal compiler built) over N uints
const lib = fs.readFileSync(libPath), LB = alloc(lib.length), REPLY = alloc(4096); u8.set(lib, LB);
const B2 = alloc(N * 4); for (let i = 0; i < N; i++) dv.setUint32(B2 + i * 4, i, true);
const name = new TextEncoder().encode('add1');
ms = await run(new Enc().cmd(9, 3, LB, lib.length, REPLY, 4096).cmd(10, 4, 3, name).cmd(11, 5, 4).cmd(1, 6, N * 4, B2)
  .cmd(40).cmd(41, 5).cmd(22, 2, 0, 6, 0).cmd(42, N, 1, 1, 64, 1, 1).cmd(44));
let ok = true; for (let i = 0; i < N; i++) if (dv.getUint32(B2 + i * 4, true) !== i + 1) { ok = false; break; }
check('compute add1', ok, `${ms.toFixed(1)} ms (first: compile + pipeline)`);
for (let i = 0; i < N; i++) dv.setUint32(B2 + i * 4, i, true);
ms = await run(new Enc().cmd(40).cmd(41, 5).cmd(22, 2, 0, 6, 0).cmd(42, N, 1, 1, 64, 1, 1).cmd(44));
ok = true; for (let i = 0; i < N; i++) if (dv.getUint32(B2 + i * 4, true) !== i + 1) { ok = false; break; }
check('compute add1 again (cached variant)', ok, `${ms.toFixed(1)} ms`);
console.log('stats', JSON.stringify(g.stats));
process.exit(process.exitCode ?? 0);
