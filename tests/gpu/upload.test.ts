// The GPU never reads stale bytes, whatever wrote them, though only what changed is uploaded (host/gpu.ts refresh, shadowed): random
// programs of CPU writes, blits, dispatches, draws and texture uploads over shared and aliased memory, in two processes, against the
// Mac's own Metal (upload-native.m) bit for bit. XNU_UPLOAD_SEEDS: how many programs.
//   node --test tests/gpu/upload.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { host, metallib, root, str, u64, f64, done } from './harness.ts';

const metal = path.join(root, 'tests/gpu/upload.metal'), lib = metallib(metal), d = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-')), native = path.join(d, 'n');
test.after(() => fs.rmSync(d, { recursive: true, force: true }));
execFileSync('clang', ['-fobjc-arc', '-O1', '-w', '-framework', 'Foundation', '-framework', 'Metal', '-o', native, path.join(root, 'tests/gpu/upload-native.m')], { stdio: ['ignore', 'pipe', 'pipe'] });
// [offset, length]: a vertex ring, a storage buffer, one over its second half, indices, an image
const BUFFERS = [[0, 65536], [65536, 65536], [98304, 32768], [131072, 16384], [147456, 16384]], IMAGE = 147456;
function program(seed) {
  let s = seed * 2654435761 >>> 0; const rnd = (n) => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return Math.floor(s / 4294967296 * n); }, w = (n) => rnd(n >> 2) << 2;
  const cpu = (off, len): any[] => (off >= BUFFERS[3][0] && off < BUFFERS[4][0] ? ['idx', [off & ~1, len >> 1, rnd(255) + 1]] : ['cpu', [off, len, rnd(255) + 1]]), groups: any[] = BUFFERS.map(([o, n]) => cpu(o, n));
  // indices that stay within the ring from any offset used
  const op = () => {
    switch (rnd(8)) {
      case 0: { const b = rnd(3), off = w(BUFFERS[b][1] - 4096); return ['fill', b, off, 4 + w(4092), rnd(2) * rnd(256)]; }
      case 1: { const a = rnd(2), b = 1 - a, n = 4 + w(4000); return ['copy', a, w(BUFFERS[a][1] - 4096), b, w(BUFFERS[b][1] - 4096), n]; }
      case 2: return ['b2t', [0, 1, 4][rnd(3)], 0, rnd(16), rnd(16), 16 + rnd(32), 16 + rnd(32)];
      case 3: { const b = rnd(3); return ['t2b', b, b === 2 ? w(12000) : rnd(4) * 2048, 1 + rnd(64)]; }
      case 4: return ['t2t', 1 + rnd(64), 1 + rnd(64)];
      case 5: { const alias = rnd(3); return ['comp', [0, 2, 1][alias], rnd(16) * 256, [1, 1, 0][alias], rnd(16) * 256 + 1024, rnd(1000), 1 + rnd(30), rnd(64)]; }
      default: { const indexed = rnd(2); return ['draw', rnd(2), rnd(2), rnd(32) * 256, indexed ? 3 : -1, indexed ? rnd(64) * 2 : 0, 3 * (1 + rnd(12)), rnd(3), rnd(16) * 256, rnd(256), rnd(8)]; }
    }
  };
  for (let g = 0; g < 160; g++) {
    for (let k = rnd(4); k > 0; k--) {   // the CPU: a few bytes, a range, an image's rows; the indices stay small
      const b = rnd(5), [o, n] = BUFFERS[b], len = [1 + rnd(8), 1 + rnd(300), 1 + rnd(5000)][rnd(3)], off = rnd(n - len), was = groups.filter((x) => x[0] === 'cpu' || x[0] === 'idx');
      groups.push(rnd(3) ? cpu(o + off, len) : was[Math.max(0, was.length - 1 - rnd(12))]);   // (or again what it wrote: the GPU may have written there since)
    }
    const r = rnd(6);
    if (r === 0) groups.push(['tex', [0, 0, 64, 64, IMAGE]]);
    else if (r === 1) { const x = rnd(40), y = rnd(40); groups.push(['tex', [x, y, 1 + rnd(24), 1 + rnd(24), IMAGE + y * 256 + x * 4]]); }
    else { const ops = Array.from({ length: 1 + rnd(6) }, op); groups.push(['gpu', ops, rnd(2)]); }
    if (g % 8 === 7) groups.push(['check', []]);
  }
  return { buffers: BUFFERS, groups };
}
async function run(p, env = {}) {
  const H = await host({ env }), P = [H.process(1 << 20), H.process(3 << 20)], M = H.alloc(262144), outs = []; H.u8.fill(0, M, M + 262144);
  const L = H.put(lib), none = Array(7).fill([0, 0, 0, 0, 1, 0, 1, 0, 15]).flat();
  const mem = (off) => M + off, px = H.alloc(16384);
  // the target and the sampled texture are one process's; the other works on buffers alone
  for (const [k, q] of P.entries()) await q.run([9, 1, L, lib.length, H.alloc(65536), 65536], [10, 2, 1, str('vs'), 0], [10, 3, 1, str('vsIn'), 0], [10, 4, 1, str('fs'), 0], [10, 5, 1, str('comp'), 0], [11, 6, 5], ...BUFFERS.map(([o, n], i) => [1, 10 + i, n, mem(o)]),
    ...(k ? [] : [[12, 7, 2, 4, 1, 70, 0, 0, 0, 1, 0, 1, 0, 15, ...none, 0, 0, 1, 0, 0], [12, 8, 3, 4, 1, 70, 0, 0, 0, 1, 0, 1, 0, 15, ...none, 0, 0, 1, 2, 0, 36, 0, 5, 1, 36, 4, 5, 1, 5, 8, 1, 1],
      [3, 20, 2, 70, 64, 64, 1, 1, 1, 1, 5, 0, 0], [3, 21, 2, 70, 64, 64, 1, 1, 1, 1, 5, 0, 0], [6, 20, 0, 0, 0, 64, 64, 1, 0, 0, 256, 0, H.put(Buffer.alloc(16384))], [6, 21, 0, 0, 0, 64, 64, 1, 0, 0, 256, 0, H.put(Buffer.alloc(16384))]]));
  assert.deepEqual([...P[0].problems(), ...P[1].problems()], []);
  const enc = (op) => {
    const [k, a, b, c, e, f, g, h, i, j, l] = op;
    if (k === 'fill') return [[50, 10 + a, b, c, e]];
    if (k === 'copy') return [[51, 10 + a, b, 10 + c, e, f]];
    if (k === 'b2t') return [[52, 10 + a, b, 256, 16384, f, g, 1, 20, 0, 0, c, e, 0]];
    if (k === 't2b') return [[53, 21, 0, 0, 0, 0, 0, 64, c, 1, 10 + a, b, 256, 16384]];
    if (k === 't2t') return [[54, 21, 0, 0, 0, 0, 0, a, b, 1, 20, 0, 0, 0, 0, 0]];
    if (k === 'comp') { const kk = Buffer.alloc(8); kk.writeUInt32LE(f, 0); kk.writeUInt32LE(h, 4); return [[40], [41, 6], [22, 2, 0, 10 + a, b], [22, 2, 1, 10 + c, e], [23, 2, 2, u64(8), kk], [43, g, 1, 1, 16, 1, 1], [44]]; }
    const kk = Buffer.alloc(8); kk.writeUInt32LE(j, 0);
    return [[20, 1, 21, 0, 0, 1, 1, ...[0, 0, 0, 0].map(f64), 0, 0, 0, f64(1)], [21, a ? 8 : 7], [22, 0, a ? 5 : 0, 10 + b, c], [22, 1, 0, 10 + h, i], [23, 1, 1, u64(4), kk], [24, 1, 0, 20], e < 0 ? [28, 3, l, g, 1, 0] : [29, 3, g, 0, 10 + e, f, 1, l, 0], [30]];
  };
  for (const [kind, x, q = 0] of p.groups) {
    if (kind === 'cpu') for (let i = 0; i < x[1]; i++) H.u8[mem(x[0] + i)] = (x[2] * 31 + i * 17 + (i >> 3) * x[2]) & 255;
    else if (kind === 'idx') for (let i = 0; i < x[1]; i++) H.dv.setUint16(mem(x[0] + i * 2), (x[2] * 31 + i * 17) & 2047, true);
    else if (kind === 'tex') await P[0].run([6, 20, x[0], x[1], 0, x[2], x[3], 1, 0, 0, 256, 0, mem(x[4])]);
    else if (kind === 'check') { await P[0].run([7, 21, 0, 0, 0, 64, 64, 1, 0, 0, 256, 0, px]); outs.push(Buffer.concat([H.u8.slice(mem(0), mem(262144)), H.u8.slice(px, px + 16384)])); }
    else {   // what needs the textures is the first process's
      const own = x.some((o) => ['draw', 'b2t', 't2b', 't2t'].includes(o[0])) ? 0 : q;
      await P[own].run(...x.flatMap(enc));
    }
  }
  assert.deepEqual([...P[0].problems(), ...P[1].problems()], []); assert.deepEqual(H.drops(), {});
  return { out: Buffer.concat(outs), stats: H.g.stats };
}
for (let seed = 1; seed <= Number(process.env.XNU_UPLOAD_SEEDS ?? 4); seed++) test(`a random program, seed ${seed}`, async (t) => {
  const p = program(seed); fs.writeFileSync(path.join(d, 'ops.json'), JSON.stringify(p));
  execFileSync(native, [metal, path.join(d, 'ops.json'), path.join(d, 'out')], { stdio: ['ignore', 'pipe', 'pipe'] });
  const want = fs.readFileSync(path.join(d, 'out')), { out, stats } = await run(p);
  assert.equal(out.length, want.length);
  for (let i = 0; i < want.length; i++) if (want[i] !== out[i]) { const rec = 262144 + 16384, k = Math.floor(i / rec), o = i % rec; assert.fail(`check ${k}: ${o < 262144 ? `memory byte ${o}` : `pixel ${(o - 262144) >> 2 & 63},${(o - 262144) >> 8}`}: ${out[i]}, Metal ${want[i]}`); }
  const whole = seed === 1 ? (await run(p, { XNU_GPU_UPLOAD: 'whole' })).stats : null;
  t.diagnostic(`uploaded ${stats.upBytes}, compared ${(stats as any).compared}${whole ? `; everything again: ${whole.upBytes}` : ''}`);
  if (whole) assert.ok(stats.upBytes < whole.upBytes / 2);
});
done(test);
