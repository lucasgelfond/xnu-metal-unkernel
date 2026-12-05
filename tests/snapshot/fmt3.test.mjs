// Unit tests for web/snapshot.mjs format 3 (LZ4 + gzip, zero-skip, incremental append, corruption refusal).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { saveMachine, openMachine, memoryWriter, readJit, readGpu, FILE } from '../../web/snapshot.mjs';

// Minimal in-memory OPFS mock supporting FileSystemSyncAccessHandle + move()
const files = new Map();
function makeHandle(name) {
  return {
    async createSyncAccessHandle() {
      let buf = files.get(name) ?? new Uint8Array(0);
      const save = () => files.set(name, buf);
      return {
        getSize: () => buf.byteLength,
        truncate(n) {
          const nb = new Uint8Array(n);
          nb.set(buf.subarray(0, Math.min(n, buf.byteLength)));
          buf = nb; save();
        },
        read(dst, { at = 0 } = {}) {
          const n = Math.min(dst.byteLength, Math.max(0, buf.byteLength - at));
          dst.set(buf.subarray(at, at + n));
          return n;
        },
        write(src, { at = 0 } = {}) {
          const end = at + src.byteLength;
          if (end > buf.byteLength) {
            const nb = new Uint8Array(end);
            nb.set(buf);
            buf = nb;
          }
          buf.set(src, at); save();
          return src.byteLength;
        },
        flush() {},
        close() {},
      };
    },
    async move(newName) {
      files.set(newName, files.get(name));
      files.delete(name);
    },
  };
}
const mockDir = {
  async getFileHandle(name, { create = false } = {}) {
    if (!files.has(name)) {
      if (!create) { const e = new Error('not found'); e.name = 'NotFoundError'; throw e; }
      files.set(name, new Uint8Array(0));
    }
    return makeHandle(name);
  },
  async removeEntry(name) { files.delete(name); },
};
Object.defineProperty(globalThis, 'navigator', {
  value: { hardwareConcurrency: 4, storage: { getDirectory: async () => mockDir } },
  configurable: true,
});

function makeMem(sizeMiB, shared = false) {
  const bytes = sizeMiB << 20;
  const buf = shared ? new SharedArrayBuffer(bytes) : new ArrayBuffer(bytes);
  const u8 = new Uint8Array(buf);
  // Leave half the units all-zero; fill the rest with mixed patterns
  for (let u = 0; u < bytes; u += 262144) {
    if ((u >>> 18) % 2 === 0) continue; // all-zero unit
    for (let i = 0; i < 65536; i++) u8[u + i] = (i * 7 + (u >>> 18)) & 0xff;
    // incompressible random tail in unit 3
    if ((u >>> 18) === 3) u8.set(crypto.randomBytes(65536), u + 131072);
  }
  return u8;
}

const stamp = { kind: 'page', cpus: 4, kernel: 'k', kwemu: 'w', code: 'c', env: 'e', net: false, gpu: null, disk: { key: 'd' }, mode: 'multi' };
const disk = { key: 'd', token: 't1', indexLen: 10, dataLen: 20 };

async function runRoundTrip(codecName, shared) {
  files.clear();
  const mem = makeMem(4, shared); // 4 MiB = 16 units (8 zero, 8 non-zero)
  const gpuTex = new Uint8Array(512 * 1024);
  for (let i = 0; i < gpuTex.length; i += 4) { gpuTex[i] = i & 0xff; gpuTex[i + 3] = 255; }
  const jit = [[7, new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 42, 43])]];
  const state = {
    memory: mem,
    meta: { utcNs: '1000000000' },
    jit,
    gpu: { json: '{"ok":true}', blobs: [new Uint8Array([1, 2, 3, 4])], *textures() { yield gpuTex; } },
    planes: [],
  };
  const r1 = await saveMachine(state, { stamp, extra: { tail: 'hi' }, disk, opts: { codec: codecName } });
  assert.equal(r1.mode, 'full');
  assert.equal(r1.codec, codecName);
  assert.equal(r1.zero, 8, `${codecName}: expected 8 zero units`);
  assert.equal(r1.written, 8 + 1 + 3, `${codecName}: 8 mem + 1 jit + 3 gpu parts`);

  // Verify open + restore
  const o1 = await openMachine({ stamp, disk: () => null });
  assert.ok(!o1.refused, `${codecName}: refused: ${o1.refused}`);
  const dst = new Uint8Array(shared ? new SharedArrayBuffer(mem.byteLength) : new ArrayBuffer(mem.byteLength));
  await memoryWriter(o1.src, o1.meta)(dst);
  assert.deepEqual(Buffer.from(dst), Buffer.from(mem), `${codecName}: memory mismatch`);
  const j1 = await readJit(o1.src, o1.meta);
  assert.deepEqual(j1, jit);
  const g1 = await readGpu(o1.src, o1.meta);
  assert.equal(g1.json, '{"ok":true}');
  assert.deepEqual(Buffer.from(g1.blob(1)), Buffer.from(gpuTex));
  o1.close();

  // Incremental re-save: mutate 1 unit (unit 1)
  mem[262144 + 100] ^= 0xff;
  const r2 = await saveMachine(state, { stamp, extra: { tail: 'hi2' }, disk, opts: { codec: codecName } });
  assert.equal(r2.mode, 'append');
  assert.equal(r2.zero, 8);
  assert.equal(r2.written, 1, `${codecName}: only 1 changed unit should be written`);
  assert.ok(r2.reused >= 7 + 1 + 3, `${codecName}: unchanged units+jit+gpu should be reused`);

  const o2 = await openMachine({ stamp, disk: () => null });
  assert.ok(!o2.refused);
  const dst2 = new Uint8Array(mem.byteLength);
  await memoryWriter(o2.src, o2.meta)(dst2);
  assert.deepEqual(Buffer.from(dst2), Buffer.from(mem), `${codecName}: incremental restore mismatch`);
  o2.close();

  // Corrupt one byte of a live stored block -> openMachine MUST refuse before restore
  const liveOff = o2.meta.mem.units.find(Boolean)[1];
  const rawFile = files.get(FILE).slice();
  rawFile[liveOff + 5] ^= 0x55;
  files.set(FILE, rawFile);
  const o3 = await openMachine({ stamp, disk: () => null });
  assert.ok(o3.refused && o3.refused.includes('damaged'), `${codecName}: corrupt file should be refused, got ${JSON.stringify(o3)}`);
}

await runRoundTrip('lz4', false);
await runRoundTrip('lz4', true);
await runRoundTrip('gzip', false);
await runRoundTrip('none', false);

// Verify >4 GiB SharedArrayBuffer offsets (catches 32-bit shift truncation bugs on 8 GiB desktop memories)
{
  files.clear();
  const sab = new SharedArrayBuffer(5 * 1024 * 1024 * 1024); // 5 GiB = 20480 x 256 KiB units
  const u8 = new Uint8Array(sab);
  u8[123] = 0xAB;
  u8[4 * 1024 * 1024 * 1024 + 512 * 1024 + 77] = 0xCD; // unit 16386 (> 4 GiB!)
  const st = { memory: u8, meta: { utcNs: '2000000000' }, jit: null, gpu: null, planes: [] };
  const r = await saveMachine(st, { stamp, extra: {}, disk, opts: { codec: 'lz4' } });
  assert.equal(r.written, 2, `5 GiB sparse SAB should write exactly 2 units, got ${r.written}`);
  assert.equal(r.zero, 20478, `5 GiB sparse SAB should skip 20478 zero units, got ${r.zero}`);
  const o = await openMachine({ stamp, disk: () => null });
  assert.ok(!o.refused, o.refused);
  const dst = new Uint8Array(new SharedArrayBuffer(sab.byteLength));
  await memoryWriter(o.src, o.meta)(dst);
  assert.equal(dst[123], 0xAB);
  assert.equal(dst[4 * 1024 * 1024 * 1024 + 512 * 1024 + 77], 0xCD);
  o.close();
}

console.log('ALL FORMAT-3 SNAPSHOT TESTS PASSED (lz4, lz4-SAB, gzip, none, >4 GiB SAB)');
