// host/planes.ts: the display's planes (the cursor) as the kernel hands them over (port/iokit-wasm/XNUWasmDisplay.cpp
// struct Plane) and their composition above the scanout, against a reference written from the definition: a pixel of the
// display is the scanout's, with each visible plane whose rectangle holds it put over it (premultiplied), in layer order.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Planes, PLANE_BYTES, toRGBA, straight } from '../../host/planes.ts';

const BGRA = 0x42475241, RGBA = 0x52474241, RGhA = 0x52476841, L10R = 0x6c313072;
let rnd = 1;
const rand = (n) => { rnd = (Math.imul(rnd, 1103515245) + 12345) >>> 0; return (rnd >>> 8) % n; };
function desc({ layer = 1, flags = 1, surface = 7, seed = 1, w, h, bpr, format = BGRA, src = [0, 0, w, h], dst, hot = [0, 0], display = [64, 48] }: any) {
  const b = new ArrayBuffer(PLANE_BYTES), v = new DataView(b);
  [layer, flags, surface, seed, w ?? 0, h ?? 0, bpr ?? 0, format, ...(src ?? [0, 0, 0, 0]), ...(dst ?? [0, 0, 0, 0]), ...hot, ...display].forEach((x, i) => v.setInt32(i * 4, x | 0, true));
  return new Uint8Array(b);
}
const set = (p, d, px = null) => { let read = 0; p.set((n) => d.subarray(0, n), (n) => { read++; return px.subarray(0, n); }); return read; };
// premultiplied pixels [r, g, b, a] -> a surface with padded rows
function surface(w, h, pix, format = BGRA, pad = 16) {
  const bytes = format === RGhA ? 8 : 4, bpr = w * bytes + pad, out = new Uint8Array(bpr * h), v = new DataView(out.buffer);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const [r, g, b, a] = pix(x, y), o = y * bpr + x * bytes;
    if (format === BGRA) out.set([b, g, r, a], o);
    else if (format === RGBA) out.set([r, g, b, a], o);
    else if (format === L10R) v.setUint32(o, ((Math.round(a / 85) << 30) | (Math.round(r * 1023 / 255) << 20) | (Math.round(g * 1023 / 255) << 10) | Math.round(b * 1023 / 255)) >>> 0, true);
    else [r, g, b, a].forEach((c, i) => v.setUint16(o + 2 * i, toHalf(c / 255), true));
  }
  return { bpr, px: out };
}
function toHalf(f) {
  if (f === 0) return 0;
  const e = Math.floor(Math.log2(f)), m = Math.round((f / 2 ** e - 1) * 1024);
  return m === 1024 ? (e + 16) << 10 : (e + 15) << 10 | m;
}
const picture = (w, h) => { const d = Array.from({ length: w * h }, () => { const a = [0, 255, rand(256)][rand(3)]; return [rand(a + 1), rand(a + 1), rand(a + 1), a]; }); return (x, y) => d[y * w + x]; };
const frame = (w, h) => Uint8Array.from({ length: w * h * 4 }, (_, i) => (i & 3) === 3 ? 255 : rand(256));

// the definition, in floating point
function reference(bg, W, H, planes) {
  const out = Float64Array.from(bg);
  for (const { pix, src, dst } of planes) for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (x < dst[0] || y < dst[1] || x >= dst[0] + dst[2] || y >= dst[1] + dst[3]) continue;
    const u = (x + 0.5 - dst[0]) / dst[2] * src[2] - 0.5, v = (y + 0.5 - dst[1]) / dst[3] * src[3] - 0.5;
    const c = [0, 0, 0, 0];
    for (const [i, wx] of [[Math.floor(u), 1 - (u - Math.floor(u))], [Math.floor(u) + 1, u - Math.floor(u)]]) for (const [j, wy] of [[Math.floor(v), 1 - (v - Math.floor(v))], [Math.floor(v) + 1, v - Math.floor(v)]]) {
      const p = pix(src[0] + Math.min(src[2] - 1, Math.max(0, i)), src[1] + Math.min(src[3] - 1, Math.max(0, j)));
      for (let k = 0; k < 4; k++) c[k] += p[k] * wx * wy;
    }
    const o = (y * W + x) * 4;
    for (let k = 0; k < 3; k++) out[o + k] = Math.min(255, c[2 - k] + out[o + k] * (1 - c[3] / 255));
  }
  return out;
}
function close(got, want, tol, what) {
  for (let i = 0; i < got.length; i++) if ((i & 3) !== 3 && Math.abs(got[i] - want[i]) > tol) assert.fail(`${what}: byte ${i} (x ${(i >> 2) % 64}, y ${(i >> 2) / 64 | 0}): ${got[i]}, want ${want[i]}`);
}
const W = 64, H = 48;
function one(opts, tol, what) {
  const { w = 16, h = 16, format = BGRA } = opts, pix = opts.pix ?? picture(w, h), s = surface(w, h, pix, format), p = new Planes(), src = opts.src ?? [0, 0, w, h];
  set(p, desc({ w, h, bpr: s.bpr, format, src, dst: opts.dst, display: [W, H] }), s.px);
  const bg = frame(W, H);
  close(p.compose(bg.slice(), W, H), reference(bg, W, H, [{ pix: opts.ref ?? pix, src, dst: opts.dst }]), tol, what);
}

test('position and alpha: the picture over the scanout at its place, every place', () => {
  for (const dst of [[0, 0, 16, 16], [5, 9, 16, 16], [W - 16, H - 16, 16, 16]]) for (let i = 0; i < 8; i++) one({ dst }, 1, `at ${dst}`);
});
test('clipping: a rectangle beyond the display, and a source cut as kern_SwapSetLayer cuts it', () => {
  for (const dst of [[-7, 3, 16, 16], [3, -9, 16, 16], [W - 5, H - 6, 16, 16], [-100, -100, 16, 16], [W, H, 16, 16]]) one({ dst }, 1, `at ${dst}`);
  one({ dst: [0, 0, 9, 5], src: [7, 11, 9, 5] }, 1, 'cut at the top left');
  one({ dst: [W - 4, 10, 4, 16], src: [0, 0, 4, 16] }, 1, 'cut at the right');
});
test('scaling: linear, within the source', () => {
  for (const dst of [[2, 2, 32, 32], [2, 2, 24, 40], [10, 10, 8, 8], [10, 10, 11, 13]]) one({ dst }, 1.6, `to ${dst}`);
  one({ dst: [3, 3, 20, 20], src: [4, 4, 8, 8] }, 1.6, 'a part');
});
test('formats: BGRA, RGBA, half floats, 10 bits; another is shown as BGRA and said once', () => {
  for (const format of [BGRA, RGBA, RGhA]) one({ format, dst: [4, 4, 16, 16] }, 1, format.toString(16));
  const opaque = (() => { const q = picture(16, 16); return (x, y) => { const [r, g, b] = q(x, y); return [r, g, b, 255]; }; })();
  one({ format: L10R, dst: [4, 4, 16, 16], pix: opaque }, 1, 'l10r');
  const logs = [], p = new Planes({ log: ((t) => { logs.push(t); }) as any }), s = surface(4, 4, () => [1, 2, 3, 255]);
  for (let i = 0; i < 3; i++) set(p, desc({ w: 4, h: 4, bpr: s.bpr, format: 0x34323076, dst: [0, 0, 4, 4], seed: i + 1 }), s.px);
  assert.equal(logs.length, 1);
  assert.deepEqual([...p.compose(new Uint8Array(W * H * 4), W, H).subarray(0, 3)], [3, 2, 1]);
});
test('the word-at-a-time BGRA copy is the other one\'s', () => {
  const s = surface(13, 7, picture(13, 7)), odd = new Uint8Array(s.px.length + 1);
  odd.set(s.px, 1);
  assert.deepEqual(toRGBA(s.px, 13, 7, s.bpr, BGRA), toRGBA(odd.subarray(1), 13, 7, s.bpr, BGRA));
});
test('several planes: the lowest layer first, whatever the order of the swaps', () => {
  const a = picture(16, 16), b = picture(16, 16), sa = surface(16, 16, a), sb = surface(16, 16, b), p = new Planes(), bg = frame(W, H);
  set(p, desc({ layer: 3, w: 16, h: 16, bpr: sb.bpr, dst: [10, 10, 16, 16], surface: 9 }), sb.px);
  set(p, desc({ layer: 1, w: 16, h: 16, bpr: sa.bpr, dst: [4, 6, 16, 16] }), sa.px);
  close(p.compose(bg.slice(), W, H), reference(bg, W, H, [{ pix: a, src: [0, 0, 16, 16], dst: [4, 6, 16, 16] }, { pix: b, src: [0, 0, 16, 16], dst: [10, 10, 16, 16] }]), 1.5, 'two');
});
test('a move reads no pixels; a new seed with the same picture is a move; another picture, off and on again', () => {
  const ev = [], p: any = new Planes({ onChange: (q, img) => ev.push([q.visible, img, ...q.dst.slice(0, 2)]) }), s = surface(16, 16, picture(16, 16)), t = surface(16, 16, picture(16, 16));
  const d = (x, more?: any) => desc({ w: 16, h: 16, bpr: s.bpr, dst: [x, 0, 16, 16], flags: 3, hot: [4, 5], ...more });
  assert.equal(set(p, d(0), s.px), 1);
  assert.equal(set(p, d(1), s.px), 0);
  assert.equal(set(p, d(2, { seed: 2, surface: 8 }), s.px), 1);
  assert.equal(set(p, d(3, { seed: 3 }), t.px), 1);
  assert.deepEqual(p.planes[1].hot, [4, 5]);
  set(p, desc({ flags: 0 }));
  set(p, desc({ flags: 0 }));   // off twice: said once
  assert.equal(p.visible().length, 0);
  const bg = frame(W, H);
  assert.deepEqual(p.compose(bg.slice(), W, H), bg);
  assert.equal(set(p, d(4, { seed: 3 }), t.px), 1);   // read again (it may have changed while off), the same picture: no new image
  assert.deepEqual(ev, [[true, true, 0, 0], [true, false, 1, 0], [true, false, 2, 0], [true, true, 3, 0], [false, false, 0, 0], [true, false, 4, 0]]);
  assert.deepEqual(p.stats, { calls: 6 + 1, images: 2, sameImages: 2, moves: 2, offs: 1 });
});
test('layer 0 and beyond 3 are not planes', () => {
  const p: any = new Planes();
  for (const layer of [0, 4, 0xffffffff]) set(p, desc({ layer, w: 4, h: 4, bpr: 16, dst: [0, 0, 4, 4] }), new Uint8Array(64));
  assert.equal(p.stats.calls, 0);
});
test('straight alpha round trip', () => {
  for (let i = 0; i < 2000; i++) {
    const a = rand(256), c = rand(a + 1), [r, , , q] = straight(Uint8Array.of(c, 0, 0, a));
    assert.ok(a === 0 || (q === a && Math.abs(Math.round(r * a / 255) - c) <= 1));
  }
});
