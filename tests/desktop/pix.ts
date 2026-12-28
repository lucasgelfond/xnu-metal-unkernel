// Pixel helpers for the desktop smoke test: a PNG decoder (8-bit RGB/RGBA/gray, any filter, no interlace;
// what Playwright's screenshots and the saved checkpoints are), region statistics, and the detectors for the
// Dock, windows and Calculator's buttons. No dependencies; unit-tested on real screenshots (pix.test.ts).
import zlib from 'node:zlib';

// image = { w, h, d } with d a Uint8Array of RGBA
export function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let o = 8, w = 0, h = 0, depth = 0, ct = 0, il = 0; const idat = [];
  let plte = null;
  while (o < buf.length) {
    const len = buf.readUInt32BE(o), type = buf.toString('latin1', o + 4, o + 8), body = buf.subarray(o + 8, o + 8 + len);
    if (type === 'IHDR') { w = body.readUInt32BE(0); h = body.readUInt32BE(4); depth = body[8]; ct = body[9]; il = body[12]; }
    else if (type === 'PLTE') plte = body;
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    o += 12 + len;
  }
  if (depth !== 8 || il !== 0 || ![0, 2, 3, 4, 6].includes(ct)) throw new Error(`unsupported PNG (depth ${depth}, colour type ${ct}, interlace ${il})`);
  const bpp = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ct], stride = w * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const cur = new Uint8Array(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[dst + x - bpp] : 0, b = y ? cur[dst - stride + x] : 0, c = x >= bpp && y ? cur[dst - stride + x - bpp] : 0;
      let v = raw[src + x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      cur[dst + x] = v & 255;
    }
  }
  const d = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const s = i * bpp;
    if (ct === 2 || ct === 6) { d[i * 4] = cur[s]; d[i * 4 + 1] = cur[s + 1]; d[i * 4 + 2] = cur[s + 2]; d[i * 4 + 3] = ct === 6 ? cur[s + 3] : 255; }
    else if (ct === 0 || ct === 4) { d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = cur[s]; d[i * 4 + 3] = ct === 4 ? cur[s + 1] : 255; }
    else { d[i * 4] = plte[cur[s] * 3]; d[i * 4 + 1] = plte[cur[s] * 3 + 1]; d[i * 4 + 2] = plte[cur[s] * 3 + 2]; d[i * 4 + 3] = 255; }
  }
  return { w, h, d };
}

export const px = (im, x, y) => { const i = (y * im.w + x) * 4; return [im.d[i], im.d[i + 1], im.d[i + 2]]; };
export const lum = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;
const clampRect = (im, [x, y, w, h]: number[]) => { const x0 = Math.max(0, Math.round(x)), y0 = Math.max(0, Math.round(y)); return [x0, y0, Math.min(im.w, Math.round(x + w)) - x0, Math.min(im.h, Math.round(y + h)) - y0]; };

// How much a region differs between two pictures of the same size: the fraction of pixels whose
// largest channel difference exceeds `tol` (JPEG-free screenshots of a canvas: 0 when nothing moved; 12 absorbs dithering).
export function diffFraction(a, b, rect, tol = 12) {
  const [x0, y0, w, h] = clampRect(a, rect); if (w <= 0 || h <= 0) return 0;
  let n = 0;
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) {
    const i = (y * a.w + x) * 4;
    if (Math.abs(a.d[i] - b.d[i]) > tol || Math.abs(a.d[i + 1] - b.d[i + 1]) > tol || Math.abs(a.d[i + 2] - b.d[i + 2]) > tol) n++;
  }
  return n / (w * h);
}

// The Dock. macOS draws it as a translucent rounded bar of app icons at the bottom edge, centred; the wallpaper
// above it is smooth. In the band (bottom 12% of the screen, minus the last 4 rows) we count the pixels that are
// not near the band's most common colour (the wallpaper or its blurred material) and the distinct colours (5 bits
// a channel): a bare wallpaper gives < 3% and < 40 colours, the Dock's icons > 25% and hundreds of colours.
// Thresholds are loose on purpose: the test wants "the Dock drew", not its exact look.
export function dockBand(im) { return [Math.round(im.w * 0.1), Math.round(im.h * 0.9), Math.round(im.w * 0.8), Math.round(im.h * 0.1) - 4]; }
export function dockStats(im) {
  const [x0, y0, w, h] = clampRect(im, dockBand(im));
  const hist = new Map();
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) {
    const i = (y * im.w + x) * 4, k = (im.d[i] >> 3) << 10 | (im.d[i + 1] >> 3) << 5 | (im.d[i + 2] >> 3);
    hist.set(k, (hist.get(k) ?? 0) + 1);
  }
  let top = -1, topN = 0;
  for (const [k, n] of hist) if (n > topN) { top = k; topN = n; }
  const tr = (top >> 10) << 3, tg = ((top >> 5) & 31) << 3, tb = (top & 31) << 3;
  let far = 0;
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) {
    const i = (y * im.w + x) * 4;
    if (Math.abs(im.d[i] - tr) > 28 || Math.abs(im.d[i + 1] - tg) > 28 || Math.abs(im.d[i + 2] - tb) > 28) far++;
  }
  return { colors: hist.size, far: far / (w * h) };
}
export const dockVisible = (im) => { const s = dockStats(im); return s.far > 0.12 && s.colors > 100; };

// A light window (Finder) on the dark desktop: rows below the menu bar and above the Dock with a long bright run,
// then the columns bright in those rows. Returns { x, y, w, h } or null. The desktop's icons are narrower than
// 30% of the screen, so they do not count. Needs a window of at least 30% x 20% of the screen.
export function findLightWindow(im, { minLum = 150 } = {}) {
  const top = Math.round(im.h * 0.045), bot = Math.round(im.h * 0.9);
  const rowBright = new Int32Array(im.h);
  for (let y = top; y < bot; y++) { let n = 0; for (let x = 0; x < im.w; x++) { const [r, g, b] = px(im, x, y); if (lum(r, g, b) > minLum) n++; } rowBright[y] = n; }
  const need = im.w * 0.3;
  let y0 = -1, y1 = -1;
  for (let y = top; y < bot; y++) if (rowBright[y] >= need) { if (y0 < 0) y0 = y; y1 = y; }
  if (y0 < 0 || y1 - y0 < im.h * 0.2) return null;
  const colBright = new Int32Array(im.w);
  for (let x = 0; x < im.w; x++) { let n = 0; for (let y = y0; y <= y1; y++) { const [r, g, b] = px(im, x, y); if (lum(r, g, b) > minLum) n++; } colBright[x] = n; }
  let x0 = -1, x1 = -1;
  for (let x = 0; x < im.w; x++) if (colBright[x] >= (y1 - y0) * 0.4) { if (x0 < 0) x0 = x; x1 = x; }
  if (x0 < 0) return null;
  return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

// Connected blobs of pixels satisfying `pred(r, g, b)`, 4-connected: [{ x, y, w, h, n, cx, cy }].
export function blobs(im, pred, { minN = 1 } = {}) {
  const seen = new Uint8Array(im.w * im.h), out = [], stack = [];
  for (let s = 0; s < im.w * im.h; s++) {
    if (seen[s]) continue;
    const i = s * 4; if (!pred(im.d[i], im.d[i + 1], im.d[i + 2])) { seen[s] = 1; continue; }
    let x0 = im.w, y0 = im.h, x1 = 0, y1 = 0, n = 0, sx = 0, sy = 0; stack.push(s); seen[s] = 1;
    while (stack.length) {
      const c = stack.pop(), cx = c % im.w, cy = (c / im.w) | 0;
      n++; sx += cx; sy += cy; if (cx < x0) x0 = cx; if (cx > x1) x1 = cx; if (cy < y0) y0 = cy; if (cy > y1) y1 = cy;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = cx + dx, ny = cy + dy; if (nx < 0 || ny < 0 || nx >= im.w || ny >= im.h) continue;
        const t = ny * im.w + nx; if (seen[t]) continue; seen[t] = 1;
        const j = t * 4; if (pred(im.d[j], im.d[j + 1], im.d[j + 2])) stack.push(t);
      }
    }
    if (n >= minN) out.push({ x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1, n, cx: sx / n, cy: sy / n });
  }
  return out;
}

// Calculator (macOS 26): a dark rounded window whose right column holds the operator buttons, orange discs
// (~46 px across at the 992 px-wide screen) in a column, 52 px apart. Finding the window means finding that
// column: orange blobs of disc size and shape (so Books' or Automator's icons do not count), at least 3 of them
// with the same centre x (within 3 px) and equal spacing (within 4 px). Everything else is a table in CALC,
// relative to the centre of the topmost disc (the division button), measured on
// docs/checkpoint-2026-11-30/chrome-calculator-42.png (992 x 745) and scaled by the screen width / 992.
const isOrange = (r, g, b) => r > 225 && g > 110 && g < 185 && b < 60;
export function findCalculator(im) {
  const k = im.w / 992;
  const discs = blobs(im, isOrange, { minN: 600 * k * k }).filter((b) => b.w > 36 * k && b.w < 58 * k && b.h > 36 * k && b.h < 58 * k && b.n > 0.6 * b.w * b.h);
  let best = null;
  for (const a of discs) {
    const col = discs.filter((b) => Math.abs(b.cx - a.cx) < 3 * k).sort((p, q) => p.cy - q.cy);
    if (col.length < 3) continue;
    let ok = true; const sp = col[1].cy - col[0].cy;
    for (let i = 1; i < col.length; i++) if (Math.abs(col[i].cy - col[i - 1].cy - sp) > 4 * k) ok = false;
    if (!ok || sp < 45 * k || sp > 60 * k) continue;
    if (!best || col.length > best.col.length) best = { col, sp };
  }
  if (!best) return null;
  const ox = best.col[0].cx, oy = best.col[0].cy, sp = best.sp;
  // the column may start below the division button if it is hidden; Calculator's own first operator is the top one
  const at = (dx, dy) => [Math.round(ox + dx * sp), Math.round(oy + dy * sp)];
  return { ox, oy, sp, discs: best.col.length, k, at,
    buttons: Object.fromEntries(Object.entries(CALC.buttons).map(([n, [dx, dy]]) => [n, at(dx, dy)])),
    display: (() => { const [dx0, dy0, dx1, dy1] = CALC.display; const [x0, y0] = at(dx0, dy0), [x1, y1] = at(dx1, dy1); return [x0, y0, x1 - x0, y1 - y0]; })() };
}
// in units of the disc spacing, from the division button (column 3, row 0 below the display)
export const CALC = {
  buttons: {   // columns 0..3 = dx -3..0, rows: 0 = AC row (division at dy 0), 1 = 7 8 9 x, 2 = 4 5 6 -, 3 = 1 2 3 +, 4 = 0 . =
    '7': [-3, 1], '8': [-2, 1], '9': [-1, 1], '*': [0, 1],
    '4': [-3, 2], '5': [-2, 2], '6': [-1, 2], '-': [0, 2],
    '1': [-3, 3], '2': [-2, 3], '3': [-1, 3], '+': [0, 3],
    '0': [-3, 4], '=': [0, 4], 'AC': [-2, 0], '/': [0, 0],
  },
  display: [-3.4, -1.9, 0.45, -0.55],   // the read-out above the AC row: "7x6" small, "42" large
};

// Ink: the bright, not-orange, not-coloured pixels (white text) of a region, as a bit mask for comparing read-outs
// without OCR: Calculator's digits are white on near-black, so the shape of "7x6 / 42" is the same wherever the window is.
export function inkMask(im, [x, y, w, h]: number[]) {
  const [x0, y0, cw, ch] = clampRect(im, [x, y, w, h]); const m = new Uint8Array(w * h);
  for (let j = 0; j < ch; j++) for (let i = 0; i < cw; i++) { const [r, g, b] = px(im, x0 + i, y0 + j); if (lum(r, g, b) > 150 && Math.max(r, g, b) - Math.min(r, g, b) < 40) m[(y0 - y + j) * w + (x0 - x + i)] = 1; }
  return m;
}
// overlap of two masks of equal size, tolerant of 1-2 px shifts (a mask pixel counts when the other has ink within 2 px): 0..1
export function inkMatch(a, b, w, h, r = 2) {
  const near = (m, x, y) => { for (let j = Math.max(0, y - r); j <= Math.min(h - 1, y + r); j++) for (let i = Math.max(0, x - r); i <= Math.min(w - 1, x + r); i++) if (m[j * w + i]) return true; return false; };
  let na = 0, hit = 0, nb = 0, hitb = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (a[y * w + x]) { na++; if (near(b, x, y)) hit++; }
    if (b[y * w + x]) { nb++; if (near(a, x, y)) hitb++; }
  }
  if (!na || !nb) return 0;
  return Math.min(hit / na, hitb / nb);
}

// Rough count of "text-like" bright pixels in a region (used as a weak signal that something was typed).
export function inkCount(im, rect) { const m = inkMask(im, rect); let n = 0; for (const v of m) n += v; return n; }

// Calculator whether or not it is the active window: an inactive one draws its operator buttons grey, not orange
// (docs/checkpoint-2026-11-30/chrome-restored-after-reboot.png), so findCalculator cannot see it. Its keys are all
// dark-grey discs of one size on a 52 px grid: >= 8 of them, >= 3 columns and >= 3 rows with 52 px steps.
// Returns { x, y } of the grid's top-left disc centre and the disc count, or null. For "is a Calculator window up", not for clicking.
const isGreyDisc = (r, g, b) => r >= 40 && r <= 100 && Math.abs(r - g) < 6 && Math.abs(g - b) < 8;
export function findCalculatorAny(im) {
  const k = im.w / 992;
  const discs = blobs(im, isGreyDisc, { minN: 500 * k * k }).filter((b) => b.w > 38 * k && b.w < 58 * k && b.h > 38 * k && b.h < 58 * k && b.n > 0.6 * b.w * b.h);
  const near = (v, w) => Math.abs(v - w) < 4 * k;
  for (const a of discs) {
    const cols = new Set(), rows = new Set(); let n = 0;
    for (const b of discs) {
      const dx = (b.cx - a.cx) / (52.3 * k), dy = (b.cy - a.cy) / (52.3 * k);
      if (Math.abs(dx - Math.round(dx)) * 52.3 * k > 4 * k || Math.abs(dy - Math.round(dy)) * 52.3 * k > 4 * k || Math.abs(dx) > 4 || Math.abs(dy) > 5) continue;
      cols.add(Math.round(dx)); rows.add(Math.round(dy)); n++;
    }
    if (n >= 8 && cols.size >= 3 && rows.size >= 3) return { x: a.cx, y: a.cy, discs: n };
  }
  return null;
}

// The Calculator icon in a Finder window showing /System/Applications in icon view: Finder's Applications list is
// alphabetical, so the icon sits at a fixed place from the window's top-left corner (the table, measured on
// docs/checkpoint-2026-11-30/chrome-calculator-42.png: window at 50,88; icon's centre at 715,184). The icon is a light
// squircle with a dark device in it, so we look for that dark neutral blob (about 30 x 45 px) within `tol` px of the
// expected place and return its centre, or null (then the caller uses `open -a`).
export const FINDER_ICONS = { Calculator: { rel: [665, 96], body: [30, 45] } };
export function findFinderIcon(im, win, name = 'Calculator', tol = 36) {
  const t = FINDER_ICONS[name], k = im.w / 992;
  const ex = win.x + t.rel[0] * k, ey = win.y + t.rel[1] * k;
  const c = blobs(im, (r, g, b) => r < 100 && Math.abs(r - g) < 8 && Math.abs(g - b) < 12, { minN: 400 * k * k })
    .filter((b) => Math.abs(b.w - t.body[0] * k) < 10 * k && Math.abs(b.h - t.body[1] * k) < 12 * k && Math.hypot(b.cx - ex, b.cy - ey) < tol * k);
  if (!c.length) return null;
  c.sort((a, b) => Math.hypot(a.cx - ex, a.cy - ey) - Math.hypot(b.cx - ex, b.cy - ey));
  return { x: Math.round(c[0].cx), y: Math.round(c[0].cy) };
}

// Calculator's read-out against a reference mask (ref/calc-42.json, made by make-ref.ts from the checkpoint picture):
// the ink of the display region of an active window with 7x6 / 42 on it. Score 0..1 (>= 0.8 is a match; the digits of
// a different read-out score < 0.5, see pix.test.ts).
export const packMask = (m) => Buffer.from(Uint8Array.from({ length: Math.ceil(m.length / 8) }, (_, i) => { let v = 0; for (let j = 0; j < 8; j++) if (m[i * 8 + j]) v |= 1 << j; return v; })).toString('base64');
export const unpackMask = (s, n) => { const b = Buffer.from(s, 'base64'), m = new Uint8Array(n); for (let i = 0; i < n; i++) m[i] = (b[i >> 3] >> (i & 7)) & 1; return m; };
export function calcDisplayScore(im, calc, ref) {
  const [x, y] = calc.display;
  const rect = [Math.round(x), Math.round(y), ref.w, ref.h];
  return inkMatch(inkMask(im, rect), unpackMask(ref.bits, ref.w * ref.h), ref.w, ref.h);
}
