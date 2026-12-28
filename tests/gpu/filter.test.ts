// Sampling, linear and nearest, of every pixel format Metal filters, on the host GPU path against the Mac's own Metal,
// on this host and on hosts with optional WebGPU features masked. WebGPU filters no 16-bit normalized format, 32-bit floats
// only with float32-filterable, and has none of the packed, 8-bit sRGB and extended-range formats: those are sampled from
// float copies (host/gpu.ts filterable) or filtered by fetches in the shader (AirWgsl, patched).
//   node --test tests/gpu/filter.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { FORMATS, FORMAT_FEATURES, resolveFormat } from '../../host/formats.ts';
import { host, metallib, root, str, u64, f64, done } from './harness.ts';

const metal = path.join(root, 'tests/gpu/robust.metal'), lib = metallib(metal), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'filter-'));
execFileSync('clang', ['-fobjc-arc', '-O1', '-framework', 'Foundation', '-framework', 'Metal', '-o', path.join(dir, 'native'), path.join(root, 'tests/gpu/filter-native.m')], { stdio: ['ignore', 'inherit', 'ignore'] });
// what Metal filters: all but integers, depth and stencil
const CASES = Object.keys(FORMATS).map(Number).filter((v) => { const [n, g, , o] = FORMATS[v]; return g && !o.depth && !/int$/i.test(n); });
let seed = 1;
const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 16) & 0xffff; };
function texels(v) {   // 4x4 blocks
  const [name, , bytes, o] = FORMATS[v], bpr = bytes * 4, b = Buffer.alloc(bpr * 4);
  for (let i = 0; i < b.length; i++) b[i] = rnd() & 255;
  const each = (n, f) => { for (let i = 0; i < b.length; i += n) f(i); };
  if (/32Float/.test(name)) each(4, (i) => b.writeFloatLE(rnd() / 65536 * 2 - 0.5, i));
  else if (/16Float/.test(name)) each(2, (i) => b.writeUInt16LE(0x3400 + (rnd() & 0xbff), i));
  else if (v === 92) each(4, (i) => b.writeUInt32LE(((14 << 6 | rnd() & 63) | (14 << 6 | rnd() & 63) << 11 | (14 << 5 | rnd() & 31) << 22) >>> 0, i));
  else if (v === 93) each(4, (i) => b.writeUInt32LE((rnd() & 511 | (rnd() & 511) << 9 | (rnd() & 511) << 18 | 15 << 27) >>> 0, i));
  else if (/ASTC/.test(name)) each(16, (i) => { Buffer.from('fcfdffffffffffff', 'hex').copy(b, i); for (let k = 0; k < 4; k++) b.writeUInt16LE(rnd(), i + 8 + k * 2); });   // blocks of one color
  else if (/BC6H/.test(name)) each(16, (i) => { b[i] = (b[i] & 0xe0) | 3; b[i + 1] &= 0x1f; });
  else if (v === 552) each(2, (i) => b.writeUInt16LE((300 + (rnd() & 511)) << 6, i));
  else if (v === 554) each(4, (i) => b.writeUInt32LE((300 + (rnd() & 511) | (300 + (rnd() & 511)) << 10 | (300 + (rnd() & 511)) << 20) >>> 0, i));
  return { b, bpr, w: 4 * (o.block?.[0] ?? 1), h: 4 * (o.block?.[1] ?? 1) };
}
const data = [], lines = []; let at = 0;
for (const v of CASES) { const t: any = texels(v); t.at = at; at += t.b.length; data.push(t); for (const k of [0, 1]) lines.push([v, t.w, t.h, t.bpr, t.at, k, k].join(' ')); }
fs.writeFileSync(path.join(dir, 't'), Buffer.concat(data.map((t) => t.b)));
const native = execFileSync(path.join(dir, 'native'), [metal, path.join(dir, 't')], { input: lines.join('\n') + '\n', maxBuffer: 1 << 28 });
const want = new Float32Array(native.buffer.slice(native.byteOffset, native.byteOffset + native.length));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
assert.equal(want.length, lines.length * 1024);

const T1 = 'texture-formats-tier1,texture-formats-tier2', F32 = 'float32-filterable,float32-blendable';
for (const [name, without] of [['this host', ''], ['without float32-filterable', F32], ['without the tier-1 formats', T1], ['without both', `${T1},${F32}`], ['without any optional format feature', FORMAT_FEATURES.join(',')]]) {
  test(`${CASES.length} formats, nearest and linear: ${name}`, async () => {
    const H = await host({ env: { XNU_GPU_WITHOUT: without } }), P = H.process(), { run } = P, features = new Set(H.g.device.features), out = H.alloc(4096);
    await run([9, 1, H.put(lib), lib.length, H.alloc(65536), 65536], [10, 2, 1, str('vs'), 0], [10, 3, 1, str('flt'), 0], P.pipeline(4, 2, 3), [3, 5, 2, 125, 16, 16, 1, 1, 1, 1, 5, 0, 0],
      ...[0, 1].map((k) => [8, 6 + k, k, k, 0, 0, 0, 0, 1, 0, u64(0), u64(0x447a0000), 1]));
    P.problems();
    let n = 0; const bad = [];
    for (const [i, v] of CASES.entries()) {
      const f = resolveFormat(v, features), t = data[i], id = H.id();
      if (f.reason) continue;
      await run([3, id, 2, v, t.w, t.h, 1, 1, 1, 1, 1, 0, 0], [6, id, 0, 0, 0, t.w, t.h, 1, 0, 0, t.bpr, 0, H.put(t.b)]);
      for (const k of [0, 1]) {
        await run(P.begin(5), [21, 4], [24, 1, 0, id], [25, 1, 0, 6 + k], [28, 3, 0, 3, 1, 0], [30], [7, 5, 0, 0, 0, 16, 16, 1, 0, 0, 256, 0, out]);
        const said = P.problems(); if (said.length) { bad.push(`${FORMATS[v][0]} ${k ? 'linear' : 'nearest'}: ${said[0].slice(0, 160)}`); continue; }
        let worst = 0, where = 0; const a = (i * 2 + k) * 1024;
        for (let j = 0; j < 1024; j++) { const x = want[a + j], y = H.dv.getFloat32(out + j * 4, true); if (!Number.isFinite(x) || Math.abs(x) > 1000) continue; const d = Math.abs(x - y) / Math.max(1, Math.abs(x)); if (!(d <= worst)) { worst = d; where = j; } }
        if (!(worst <= (k ? 1 / 100 : f.lossy ? 1 / 1000 : 1 / 2000))) bad.push(`${FORMATS[v][0]} ${k ? 'linear' : 'nearest'}: off by ${worst.toFixed(4)} at ${(where >> 2) % 16},${where >> 6} channel ${where & 3}: Metal ${want[a + where]}, host ${H.dv.getFloat32(out + where * 4, true)}`);
        n++;
      }
    }
    assert.deepEqual(bad, []);
    assert.ok(n >= (without.includes(',texture-compression') ? 60 : 130), `${n} cases`);
    assert.deepEqual(H.drops(), {});
  });
}
test('a target sampled with filtering in its own pass, in a 16-bit normalized format; 3D; unchanged textures are not copied again', async () => {
  for (const without of ['', F32]) {
    const H = await host({ env: { XNU_GPU_WITHOUT: without } }), P = H.process(), { run } = P, out = H.alloc(4096), m = new Uint16Array(H.mem);
    await run([9, 1, H.put(lib), lib.length, H.alloc(65536), 65536], [10, 2, 1, str('vs'), 0], [10, 3, 1, str('smp'), 0], [10, 9, 1, str('flt3'), 0], P.pipeline(4, 2, 3, 110), P.pipeline(10, 2, 9), [3, 5, 2, 110, 16, 16, 1, 1, 1, 1, 5, 0, 0],
      [8, 7, 1, 1, 0, 0, 0, 0, 1, 0, u64(0), u64(0x447a0000), 1], [3, 11, 2, 125, 16, 16, 1, 1, 1, 1, 5, 0, 0]);
    await run(P.begin(5), [21, 4], [24, 1, 0, 5], [25, 1, 0, 7], ...Array(5).fill([28, 3, 0, 3, 1, 0]), [30], [7, 5, 0, 0, 0, 16, 16, 1, 0, 0, 256, 0, out]);
    assert.deepEqual(P.problems(), []); assert.ok(Math.abs(m[(out + 5 * 256 + 24) / 2] - Math.round(0.625 * 65535)) <= 4, `${m[(out + 5 * 256 + 24) / 2]}`);   // 5 draws, an eighth each
    await run(P.begin(5), [21, 4], [24, 1, 0, 5], [25, 1, 0, 7], ...Array(12).fill([28, 3, 0, 3, 1, 0]), [30], [7, 5, 0, 0, 0, 16, 16, 1, 0, 0, 256, 0, out]);
    assert.equal(m[(out + 5 * 256 + 24) / 2], 65535);                                                                                                      // clamped, as the format is
    const box = H.alloc(256 * 8), src = new Uint16Array(H.mem, box, 1024); for (let z = 0; z < 2; z++) for (let i = 0; i < 2 * 256 / 2; i++) src[z * 256 + i] = z ? 65535 : 0;
    await run([3, 12, 7, 110, 2, 2, 2, 1, 1, 1, 1, 0, 0], [6, 12, 0, 0, 0, 2, 2, 2, 0, 0, 256, 512, box], P.begin(11), [21, 10], [24, 1, 0, 12], [25, 1, 0, 7], [28, 3, 0, 3, 1, 0], [30], [7, 11, 0, 0, 0, 16, 16, 1, 0, 0, 256, 0, out]);
    assert.deepEqual(P.problems(), []); assert.ok(Math.abs(H.dv.getFloat32(out, true) - 0.5) < 1 / 200, `${H.dv.getFloat32(out, true)}`);
    const copies = (H.g.stats as any).filterCopies;
    for (let i = 0; i < 3; i++) await run(P.begin(11), [21, 10], [24, 1, 0, 12], [25, 1, 0, 7], [28, 3, 0, 3, 1, 0], [30]);
    assert.equal((H.g.stats as any).filterCopies, copies); assert.deepEqual(P.problems(), []);
  }
});
test('drawn after its own copy was made in the same pass, then sampled by another pass: the last draw is seen', async () => {
  for (const without of ['', F32, T1]) for (const other of [false, true]) {
    const H = await host({ env: { XNU_GPU_WITHOUT: without } }), P = H.process(), { run } = P, out = H.alloc(4096);
    await run([9, 1, H.put(lib), lib.length, H.alloc(65536), 65536], [10, 2, 1, str('vs'), 0], [10, 3, 1, str('smp'), 0], P.pipeline(4, 2, 3, 110), P.pipeline(6, 2, 3), [3, 5, 2, 110, 16, 16, 1, 1, 1, 1, 5, 0, 0],
      [8, 7, 1, 1, 0, 0, 0, 0, 1, 0, u64(0), u64(0x447a0000), 1], [3, 11, 2, 125, 16, 16, 1, 1, 1, 1, 5, 0, 0]);
    const read = [P.begin(11), [21, 6], [24, 1, 0, 5], [25, 1, 0, 7], [28, 3, 0, 3, 1, 0], [30], [7, 11, 0, 0, 0, 16, 16, 1, 0, 0, 256, 0, out]];
    await run(P.begin(5), [21, 4], [24, 1, 0, 5], [25, 1, 0, 7], [28, 3, 0, 3, 1, 0], [30], ...(other ? [] : read));
    if (other) await run(...read);   // (in the next batch)
    assert.deepEqual(P.problems(), []);
    const v = H.dv.getFloat32(out + 5 * 256 + 5 * 16, true); assert.ok(Math.abs(v - 0.25) < 1 / 1000, `${without || 'this host'}: ${v}`);
  }
});
test('a multisampled 16-bit normalized texture is read by sample, not from a copy', async () => {
  const H = await host(), P = H.process(), { run } = P, out = H.alloc(4096);
  await run([9, 1, H.put(lib), lib.length, H.alloc(65536), 65536], [10, 2, 1, str('vs'), 0], [10, 3, 1, str('msr'), 0], P.pipeline(4, 2, 3),
    [3, 5, 4, 110, 16, 16, 1, 1, 4, 1, 5, 0, 0], [3, 11, 2, 125, 16, 16, 1, 1, 1, 1, 5, 0, 0]);
  await run(P.begin(5, 2, [0.25, 0.5, 0.75, 1]), [30], P.begin(11), [21, 4], [24, 1, 0, 5], [28, 3, 0, 3, 1, 0], [30], [7, 11, 0, 0, 0, 16, 16, 1, 0, 0, 256, 0, out]);
  assert.deepEqual(P.problems(), []); assert.ok(Math.abs(H.dv.getFloat32(out + 4, true) - 0.5) < 1 / 1000, `${H.dv.getFloat32(out + 4, true)}`);
});
done(test);
