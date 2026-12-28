// The display's planes above the scanout: layers 1-3 of the guest's swaps (port/iokit-wasm/XNUWasmDisplay.cpp setPlane ->
// xnu_host.fb_layer). CoreAnimation puts the cursor in one: moving or animating it is then a change of this state, with no
// composition in the guest. Who shows the display composes them above the scanout, lowest layer first: the page with an
// element of its own for each (web/planes.ts: what a display's hardware plane is to the GPU's work), Node's frame files
// with compose() below, which is also what the tests take as the rule.
//
// A plane's pixels are premultiplied by their alpha (CoreAnimation's are).

export const PLANE_BYTES = 80;   // struct Plane of XNUWasmDisplay.cpp
const VISIBLE = 1, ORIGIN = 2;

// FourCC -> bytes per pixel and a pixel's 8-bit R, G, B, A (u8: the row's bytes, o: the pixel's offset)
const half = (h) => {   // a half float as a byte: wasm_scanout.h's rule (negative and NaN 0, 1.0 and above 255)
  const e = (h >> 10) & 31, m = h & 1023;
  if (h & 0x8000 || (e === 31 && m)) return 0;
  if (e >= 15) return 255;
  return Math.floor((e ? (1 + m / 1024) * 2 ** (e - 15) : m * 2 ** -24) * 255 + 0.5);
};
export const PLANE_FORMATS = {
  0x42475241: { name: 'BGRA', bytes: 4, put: (d, i, s, o) => { d[i] = s[o + 2]; d[i + 1] = s[o + 1]; d[i + 2] = s[o]; d[i + 3] = s[o + 3]; } },
  0x52474241: { name: 'RGBA', bytes: 4, put: (d, i, s, o) => { d[i] = s[o]; d[i + 1] = s[o + 1]; d[i + 2] = s[o + 2]; d[i + 3] = s[o + 3]; } },
  0x6c313072: { name: 'l10r', bytes: 4, put: (d, i, s, o) => {   // 2 bits A, 10 R, 10 G, 10 B, little-endian
    const v = (s[o] | s[o + 1] << 8 | s[o + 2] << 16 | s[o + 3] << 24) >>> 0;
    d[i] = Math.round((v >>> 20 & 1023) * 255 / 1023); d[i + 1] = Math.round((v >>> 10 & 1023) * 255 / 1023);
    d[i + 2] = Math.round((v & 1023) * 255 / 1023); d[i + 3] = (v >>> 30) * 85;
  } },
  0x52476841: { name: 'RGhA', bytes: 8, put: (d, i, s, o) => { for (let c = 0; c < 4; c++) d[i + c] = half(s[o + 2 * c] | s[o + 2 * c + 1] << 8); } },
};

// rows of a surface as premultiplied RGBA
export function toRGBA(src, w, h, bpr, format) {
  const f = PLANE_FORMATS[format >>> 0] ?? PLANE_FORMATS[0x42475241], out = new Uint8Array(w * h * 4);
  if (f.name === 'BGRA' && !(src.byteOffset & 3) && !(bpr & 3)) {   // the cursor's, a word at a time
    const s = new Uint32Array(src.buffer, src.byteOffset, (bpr >> 2) * (h - 1) + w), d = new Uint32Array(out.buffer), row = bpr >> 2;
    for (let y = 0, i = 0; y < h; y++) for (let x = 0, o = y * row; x < w; x++, i++, o++) { const v = s[o]; d[i] = (v & 0xff00ff00) | (v & 0xff) << 16 | (v >>> 16 & 0xff); }
    return out;
  }
  for (let y = 0, i = 0; y < h; y++) for (let x = 0, o = y * bpr; x < w; x++, i += 4, o += f.bytes) f.put(out, i, src, o);
  return out;
}

// premultiplied -> straight alpha (a 2D canvas's ImageData)
export function straight(rgba) {
  const out = new Uint8ClampedArray(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    const a = rgba[i + 3];
    if (!a) continue;
    for (let c = 0; c < 3; c++) out[i + c] = Math.min(255, Math.round(rgba[i + c] * 255 / a));
    out[i + 3] = a;
  }
  return out;
}

// the image the plane shows at p.src, read at a point of the display with linear filtering, within src
function sample(p, x, y, out) {
  const [sx, sy, sw, sh] = p.src, [dx, dy, dw, dh] = p.dst, d = p.image.rgba, W = p.image.width;
  if (sw === dw && sh === dh) {
    const o = ((sy + y - dy) * W + sx + x - dx) * 4;
    for (let c = 0; c < 4; c++) out[c] = d[o + c];
    return;
  }
  const u = Math.min(sw - 1, Math.max(0, (x - dx + 0.5) * sw / dw - 0.5)), v = Math.min(sh - 1, Math.max(0, (y - dy + 0.5) * sh / dh - 0.5));
  const x0 = Math.floor(u), y0 = Math.floor(v), x1 = Math.min(sw - 1, x0 + 1), y1 = Math.min(sh - 1, y0 + 1), fx = u - x0, fy = v - y0;
  const at = (px, py, c) => d[((sy + py) * W + sx + px) * 4 + c];
  for (let c = 0; c < 4; c++) out[c] = Math.round((at(x0, y0, c) * (1 - fx) + at(x1, y0, c) * fx) * (1 - fy) + (at(x0, y1, c) * (1 - fx) + at(x1, y1, c) * fx) * fy);
}

export class Planes {
  planes: any[];
  onChange: ((p: any, changed: boolean) => void) | null;
  log: (s: string) => void;
  trace: boolean;
  stats: { calls: number; images: number; sameImages: number; moves: number; offs: number };
  unknown: number;
  // onChange(plane, imageChanged): after each change; trace: each of them logged
  constructor({ onChange = null, log = () => {}, trace = false }: { onChange?: ((p: any, changed: boolean) => void) | null; log?: (s: string) => void; trace?: boolean } = {}) {
    this.planes = [null, null, null, null];
    this.onChange = onChange; this.log = log; this.trace = trace;
    this.stats = { calls: 0, images: 0, sameImages: 0, moves: 0, offs: 0 };
    this.unknown = 0;
  }
  // a saved machine's planes, and a resumed one's
  save() { return structuredClone(this.planes); }
  load(saved) { this.planes = saved; for (const p of saved) if (p) this.onChange?.(p, true); }
  // the kernel's call: desc(n) its n bytes, pixels(n) the surface's
  set(desc, pixels) {
    const b = desc(PLANE_BYTES), v = new DataView(b.buffer, b.byteOffset, PLANE_BYTES), u = (i) => v.getUint32(4 * i, true), s = (i, n) => Array.from({ length: n }, (_, k) => v.getInt32(4 * (i + k), true));
    const layer = u(0), flags = u(1);
    if (layer < 1 || layer > 3) return;
    this.stats.calls++;
    const was = this.planes[layer], p = { layer, visible: !!(flags & VISIBLE), surface: u(2), seed: u(3), format: u(7), src: s(8, 4), dst: s(12, 4),
      hot: flags & ORIGIN ? s(16, 2) : null, display: [u(18), u(19)], image: was?.image ?? null };
    let changed = false;
    if (!p.visible) { if (!was?.visible) return; this.stats.offs++; }
    else {
      const w = u(4), h = u(5), bpr = u(6);
      if (!PLANE_FORMATS[p.format] && this.unknown !== p.format) { this.unknown = p.format; this.log(`display: a plane of pixel format 0x${p.format.toString(16)}, shown as BGRA`); }
      const same = was?.image && was.surface === p.surface && was.seed === p.seed && was.image.width === w && was.image.height === h && was.format === p.format;
      if (!same) {
        // CoreAnimation draws the cursor again at moves, in another buffer: usually the same picture
        const bytes = (PLANE_FORMATS[p.format]?.bytes ?? 4) * w, rgba = toRGBA(pixels(bpr * (h - 1) + bytes), w, h, bpr, p.format), old = was?.image;
        changed = !old || old.width !== w || old.height !== h || !equal(old.rgba, rgba);
        if (changed) { p.image = { width: w, height: h, rgba }; this.stats.images++; } else this.stats.sameImages++;
      }
      if (!changed && was?.visible) this.stats.moves++;
    }
    this.planes[layer] = p;
    if (this.trace) this.log(`display: plane ${layer} ${!p.visible ? 'off' : `${changed ? 'set' : 'moved'} surface ${p.surface} seed ${p.seed} ${p.image.width}x${p.image.height} src ${p.src} dst ${p.dst} hot ${p.hot ?? '-'}`}`);
    this.onChange?.(p, changed);
  }
  visible() { return this.planes.filter((p) => p?.visible && p.image); }
  // the planes over a BGRA frame, in place
  compose(bgra, width, height, stride = width * 4) {
    const px = [0, 0, 0, 0];
    for (const p of this.visible()) {
      const [dx, dy, dw, dh] = p.dst;
      for (let y = Math.max(0, dy); y < Math.min(height, dy + dh); y++) for (let x = Math.max(0, dx), o = y * stride + x * 4; x < Math.min(width, dx + dw); x++, o += 4) {
        sample(p, x, y, px);
        const k = 255 - px[3];
        for (let c = 0; c < 3; c++) bgra[o + c] = Math.min(255, px[2 - c] + Math.round(bgra[o + c] * k / 255));
      }
    }
    return bgra;
  }
}

function equal(a, b) {
  if (a.length !== b.length) return false;
  const x = new Uint32Array(a.buffer, a.byteOffset, a.length >> 2), y = new Uint32Array(b.buffer, b.byteOffset, b.length >> 2);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}
