// host/formats.ts over the whole MTLPixelFormat enum: every value is stored or refused with a reason, as the shader
// translator expects it, and what is stored keeps its bytes.
//   node --test tests/gpu/formats.test.ts     (macOS: the SDK's MTLPixelFormat.h is the list)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { FORMATS, FORMAT_FEATURES, resolveFormat } from '../../host/formats.ts';
import { host, airwgsl, done } from './harness.ts';

const sdk = execFileSync('xcrun', ['--show-sdk-path'], { encoding: 'utf8' }).trim();
const header = fs.readFileSync(`${sdk}/System/Library/Frameworks/Metal.framework/Headers/MTLPixelFormat.h`, 'utf8');
const named: [number, string][] = [...header.matchAll(/MTLPixelFormat(\w+)[^=\n]*=\s*(\d+)/g)].map((m): [number, string] => [Number(m[2]), m[1]]).filter(([v]) => v);
const all = new Set([...FORMAT_FEATURES, 'core-features-and-limits']), none = new Set(['core-features-and-limits']);

test(`every format of the header (${named.length}) is in the table under its name, and no other`, () => {
  assert.ok(named.length > 130);
  assert.deepEqual(named.filter(([v, n]) => FORMATS[v]?.[0] !== n), []);
  const values = new Set(named.map(([v]) => v));
  assert.deepEqual(Object.keys(FORMATS).map(Number).filter((v) => !values.has(v)), []);
});
test('each is stored or refused with a reason, with and without the optional features', () => {
  for (const features of [all, none]) for (let v = 0; v < 700; v++) {
    const f = resolveFormat(v, features);
    assert.ok(f.reason ? f.reason.length > 10 && !f.webgpu : f.webgpu && f.bytes && f.hostBytes && f.block, `${v} ${JSON.stringify(f)}`);
  }
  assert.deepEqual(named.filter(([v]) => resolveFormat(v, all).reason).map(([, n]) => n.replace(/_.*/, '')).filter((n, i, a) => a.indexOf(n) === i).sort(),
    ['ASTC', 'BGR10', 'BGRA10', 'BGRG422', 'GBGR422', 'PVRTC', 'Unspecialized']);
});
test('shaders are translated for what the host stores', async () => {
  const x: any = (await WebAssembly.instantiate(airwgsl(), {})).instance.exports;
  for (const features of [all, none]) {
    const b = Buffer.from(JSON.stringify([...features])), p = x.m2w_alloc(b.length);
    new Uint8Array(x.memory.buffer, p, b.length).set(b); x.m2w_formats(p, b.length);
    const t = JSON.parse(Buffer.from(new Uint8Array(x.memory.buffer, x.m2w_result_ptr(), x.m2w_result_len())) as any);
    for (const [v, n] of named) {
      const f = resolveFormat(v, features);
      if (f.reason) continue;   // no texture of it exists
      assert.equal(t[v]?.webgpu, f.webgpu, `${n} (${v})`);
      assert.equal(t[v].name, n);
      if (t[v].writable) assert.equal(f.store, true, `${n}: shaders may write it`);
    }
  }
});
test("the guest library's texel sizes are the table's", () => {
  const c = fs.readFileSync(new URL('../../gpu/metal2webgpu/guest/m2w_guest.c', import.meta.url), 'utf8'), t = /kTexels\[\] = \{([\s\S]*?)\n\};/.exec(c)[1];
  assert.deepEqual([...t.matchAll(/\{(\d+),(\d+),(\d+),(\d+)\}/g)].map((m) => m.slice(1).map(Number)),
    Object.entries(FORMATS).filter(([, f]) => f[2]).map(([v, f]) => [Number(v), f[2], ...((f[3] as any).block ?? [1, 1])]));
});
test('16-bit normalized texels without the tier-1 formats: in half floats, within 11 bits', () => {
  for (const v of [20, 22]) {
    const f = resolveFormat(v, none), i = Uint16Array.from({ length: 65536 }, (_, k) => k), o = new Uint16Array(f.down(f.up(new Uint8Array(i.buffer.slice(0)))).buffer);
    for (let k = 0; k < 65536; k++) {
      const a = v === 20 ? k : Math.max(-32767, (k << 16) >> 16), b = v === 20 ? o[k] : (o[k] << 16) >> 16;
      assert.ok(Math.abs(a - b) <= 17, `${f.name} ${k}: ${a} became ${b}`);
    }
  }
});
for (const without of ['', FORMAT_FEATURES.join(',')]) {
  test(`textures of every stored format: made with every usage it allows, bytes kept${without ? ' (a host without optional features)' : ''}`, async () => {
    const H = await host({ env: { XNU_GPU_WITHOUT: without }, shaders: false }), P = H.process(), features = new Set(H.g.device.features);
    let n = 0;
    for (const [v, name] of named) {
      const f = resolveFormat(v, features), t = H.id();
      if (f.reason) continue;
      const [bw, bh] = f.block, w = bw * 4, h = bh * 4, bpr = Math.ceil(f.bytes * 4 / 256) * 256, src = H.alloc(bpr * 4), dst = H.alloc(bpr * 4);
      await P.run([3, t, 2, v, w, h, 1, 1, 1, 1, 1 | (f.store ? 2 : 0) | (f.render ? 4 : 0), 0, 0]);
      assert.deepEqual(P.problems(), [], name);
      const copies = !f.depth || v === 250 || v === 253;   // (WebGPU copies no other depth, nor a stencil part, to memory)
      if (copies && !f.lossy) {
        const float = /Float/.test(name), bytes = f.bytes;
        for (let r = 0; r < 4; r++) for (let k = 0; k < bytes * 4; k++) H.u8[src + r * bpr + k] = float ? (k % 4 === 3 ? 0x3c : (r * 16 + k) & 0x3f) : /Snorm/.test(name) ? ((r * 37 + k * 11) & 0x7f) : (r * 37 + k * 11 + 5) & 0xff;
        await P.run([6, t, 0, 0, 0, w, h, 1, 0, 0, bpr, 0, src], [7, t, 0, 0, 0, w, h, 1, 0, 0, bpr, 0, dst]);
        assert.deepEqual(P.problems(), [], name);
        for (let r = 0; r < 4; r++) assert.deepEqual([...H.u8.subarray(dst + r * bpr, dst + r * bpr + bytes * 4)], [...H.u8.subarray(src + r * bpr, src + r * bpr + bytes * 4)], `${name} row ${r}`);
      }
      n++;
    }
    assert.ok(n > (without ? 45 : 95), `${n} formats`);
  });
}
done(test);
