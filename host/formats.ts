// Every MTLPixelFormat (Metal.framework's MTLPixelFormat.h, macOS 26): how host/gpu.ts stores it on WebGPU, or why it
// cannot. AirWgsl's table (src/tex/format.rs) says what a shader reads from it; tests/gpu/formats.test.ts keeps the two equal.
//   [name, WebGPU format, Metal bytes per block, options]
//   options: block [w, h]; need: the feature it needs; alt: what to store without it; render, store: true or the feature
//   that allows it as a target / write-only storage; up, down: guest bytes <-> stored texels; aspect; no: the reason
const T1 = 'texture-formats-tier1', ETC = 'texture-compression-etc2', ASTC = 'texture-compression-astc', BC = 'texture-compression-bc';
const R = { render: true }, RS = { render: true, store: true }, R1 = { render: true, store: T1 };

// 16-bit normalized <-> half floats (a host without the tier-1 formats): 11 bits of precision near 1
const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
function toHalf(v) {
  f32[0] = v;
  const x = u32[0], s = (x >>> 16) & 0x8000, e = ((x >>> 23) & 255) - 112, m = x & 0x7fffff;
  if (e >= 31) return s | 0x7c00;
  if (e <= 0) { if (e < -10) return s; const n = (m | 0x800000) >>> (1 - e); return s | ((n + 0x1000) >>> 13); }
  return s | ((((e << 10) | (m >>> 13)) + ((m >>> 12) & 1)));
}
const fromHalf = (h) => { const e = (h >> 10) & 31, m = h & 1023, s = h & 0x8000 ? -1 : 1; return s * (e === 31 ? (m ? NaN : Infinity) : e ? (1 + m / 1024) * 2 ** (e - 15) : m * 2 ** -24); };
const map16 = (f) => (b) => { const i = new Uint16Array(b.buffer, b.byteOffset, b.byteLength >> 1), o = new Uint16Array(i.length); for (let k = 0; k < i.length; k++) o[k] = f(i[k]); return new Uint8Array(o.buffer); };
const unorm = (store) => ({ webgpu: store, up: map16((v) => toHalf(v / 65535)), down: map16((h) => Math.round(Math.min(1, Math.max(0, fromHalf(h) || 0)) * 65535)), render: true });
const snorm = (store) => ({ webgpu: store, up: map16((v) => toHalf(Math.max(-1, ((v << 16) >> 16) / 32767))), down: map16((h) => Math.round(Math.min(1, Math.max(-1, fromHalf(h) || 0)) * 32767) & 0xffff), render: true });
// BGR10A2 in rgb10a2unorm: red and blue change places
const swap10 = (b) => { const i = new Uint32Array(b.buffer, b.byteOffset, b.byteLength >> 2), o = new Uint32Array(i.length); for (let k = 0; k < i.length; k++) { const v = i[k]; o[k] = ((v & 0x3ff) << 20) | ((v >>> 20) & 0x3ff) | (v & 0xc00ffc00); } return new Uint8Array(o.buffer); };

export const FORMATS = {
  1: ['A8Unorm', 'r8unorm', 1, R1], 10: ['R8Unorm', 'r8unorm', 1, R1], 11: ['R8Unorm_sRGB', 'r8unorm', 1, { store: T1 }], 12: ['R8Snorm', 'r8snorm', 1, { render: T1, store: T1 }],
  13: ['R8Uint', 'r8uint', 1, R1], 14: ['R8Sint', 'r8sint', 1, R1],
  20: ['R16Unorm', 'r16unorm', 2, { ...RS, need: T1, alt: unorm('r16float') }], 22: ['R16Snorm', 'r16snorm', 2, { ...RS, need: T1, alt: snorm('r16float') }],
  23: ['R16Uint', 'r16uint', 2, R1], 24: ['R16Sint', 'r16sint', 2, R1], 25: ['R16Float', 'r16float', 2, R1],
  30: ['RG8Unorm', 'rg8unorm', 2, R1], 31: ['RG8Unorm_sRGB', 'rg8unorm', 2, { store: T1 }], 32: ['RG8Snorm', 'rg8snorm', 2, { render: T1, store: T1 }], 33: ['RG8Uint', 'rg8uint', 2, R1], 34: ['RG8Sint', 'rg8sint', 2, R1],
  // the packed 16-bit formats are read by their bits in the shader: not targets
  40: ['B5G6R5Unorm', 'r16uint', 2, { store: T1 }], 41: ['A1BGR5Unorm', 'r16uint', 2, { store: T1 }], 42: ['ABGR4Unorm', 'r16uint', 2, { store: T1 }], 43: ['BGR5A1Unorm', 'r16uint', 2, { store: T1 }],
  53: ['R32Uint', 'r32uint', 4, RS], 54: ['R32Sint', 'r32sint', 4, RS], 55: ['R32Float', 'r32float', 4, RS],
  60: ['RG16Unorm', 'rg16unorm', 4, { ...RS, need: T1, alt: unorm('rg16float') }], 62: ['RG16Snorm', 'rg16snorm', 4, { ...RS, need: T1, alt: snorm('rg16float') }],
  63: ['RG16Uint', 'rg16uint', 4, R1], 64: ['RG16Sint', 'rg16sint', 4, R1], 65: ['RG16Float', 'rg16float', 4, R1],
  70: ['RGBA8Unorm', 'rgba8unorm', 4, RS], 71: ['RGBA8Unorm_sRGB', 'rgba8unorm-srgb', 4, R], 72: ['RGBA8Snorm', 'rgba8snorm', 4, { render: T1, store: true }], 73: ['RGBA8Uint', 'rgba8uint', 4, RS], 74: ['RGBA8Sint', 'rgba8sint', 4, RS],
  80: ['BGRA8Unorm', 'bgra8unorm', 4, { render: true, store: 'bgra8unorm-storage' }], 81: ['BGRA8Unorm_sRGB', 'bgra8unorm-srgb', 4, R],
  90: ['RGB10A2Unorm', 'rgb10a2unorm', 4, R1], 91: ['RGB10A2Uint', 'rgb10a2uint', 4, R1], 92: ['RG11B10Float', 'rg11b10ufloat', 4, { render: 'rg11b10ufloat-renderable', store: T1 }],
  93: ['RGB9E5Float', 'rgb9e5ufloat', 4, {}], 94: ['BGR10A2Unorm', 'rgb10a2unorm', 4, { ...R1, up: swap10, down: swap10 }],
  103: ['RG32Uint', 'rg32uint', 8, { render: true, store: 'core-features-and-limits' }], 104: ['RG32Sint', 'rg32sint', 8, { render: true, store: 'core-features-and-limits' }], 105: ['RG32Float', 'rg32float', 8, { render: true, store: 'core-features-and-limits' }],
  110: ['RGBA16Unorm', 'rgba16unorm', 8, { ...RS, need: T1, alt: unorm('rgba16float') }], 112: ['RGBA16Snorm', 'rgba16snorm', 8, { ...RS, need: T1, alt: snorm('rgba16float') }],
  113: ['RGBA16Uint', 'rgba16uint', 8, RS], 114: ['RGBA16Sint', 'rgba16sint', 8, RS], 115: ['RGBA16Float', 'rgba16float', 8, RS],
  123: ['RGBA32Uint', 'rgba32uint', 16, RS], 124: ['RGBA32Sint', 'rgba32sint', 16, RS], 125: ['RGBA32Float', 'rgba32float', 16, RS],
  240: ['GBGR422', null, 4, { no: '4:2:2 video texels: WebGPU has none and no conversion is written' }], 241: ['BGRG422', null, 4, { no: '4:2:2 video texels: WebGPU has none and no conversion is written' }],
  250: ['Depth16Unorm', 'depth16unorm', 2, { render: true, depth: true }], 252: ['Depth32Float', 'depth32float', 4, { render: true, depth: true }], 253: ['Stencil8', 'stencil8', 1, { render: true, depth: true }],
  255: ['Depth24Unorm_Stencil8', 'depth24plus-stencil8', 4, { render: true, depth: true }], 260: ['Depth32Float_Stencil8', 'depth32float-stencil8', 8, { render: true, depth: true, need: 'depth32float-stencil8' }],
  261: ['X32_Stencil8', 'depth32float-stencil8', 8, { render: true, depth: true, aspect: 'stencil-only', need: 'depth32float-stencil8' }], 262: ['X24_Stencil8', 'depth24plus-stencil8', 4, { render: true, depth: true, aspect: 'stencil-only' }],
  263: ['Unspecialized', null, 0, { no: 'a pipeline state without a format yet: not a texture format' }],
  552: ['BGRA10_XR', 'rgba16uint', 8, { store: true }], 554: ['BGR10_XR', 'r32uint', 4, { store: true }],
  553: ['BGRA10_XR_sRGB', null, 8, { no: 'the transfer function outside [0, 1] is not documented' }], 555: ['BGR10_XR_sRGB', null, 4, { no: 'the transfer function outside [0, 1] is not documented' }],
};
const comp = (v, name, webgpu, bytes, block, need) => { FORMATS[v] = [name, webgpu, bytes, { block, need }]; };
['bc1-rgba-unorm', 'bc1-rgba-unorm-srgb', 'bc2-rgba-unorm', 'bc2-rgba-unorm-srgb', 'bc3-rgba-unorm', 'bc3-rgba-unorm-srgb'].forEach((g, i) => comp(130 + i, `BC${1 + (i >> 1)}_RGBA${i & 1 ? '_sRGB' : ''}`, g, i < 2 ? 8 : 16, [4, 4], BC));
[[140, 'BC4_RUnorm', 'bc4-r-unorm', 8], [141, 'BC4_RSnorm', 'bc4-r-snorm', 8], [142, 'BC5_RGUnorm', 'bc5-rg-unorm', 16], [143, 'BC5_RGSnorm', 'bc5-rg-snorm', 16],
  [150, 'BC6H_RGBFloat', 'bc6h-rgb-float', 16], [151, 'BC6H_RGBUfloat', 'bc6h-rgb-ufloat', 16], [152, 'BC7_RGBAUnorm', 'bc7-rgba-unorm', 16], [153, 'BC7_RGBAUnorm_sRGB', 'bc7-rgba-unorm-srgb', 16]].forEach(([v, n, g, b]) => comp(v, n, g, b, [4, 4], BC));
['RGB_2BPP', 'RGB_2BPP_sRGB', 'RGB_4BPP', 'RGB_4BPP_sRGB', 'RGBA_2BPP', 'RGBA_2BPP_sRGB', 'RGBA_4BPP', 'RGBA_4BPP_sRGB'].forEach((n, i) => { FORMATS[160 + i] = [`PVRTC_${n}`, null, 8, { no: 'PVRTC: WebGPU has none and no decoder is written (an iOS format)' }]; });
[[170, 'EAC_R11Unorm', 'eac-r11unorm', 8], [172, 'EAC_R11Snorm', 'eac-r11snorm', 8], [174, 'EAC_RG11Unorm', 'eac-rg11unorm', 16], [176, 'EAC_RG11Snorm', 'eac-rg11snorm', 16],
  [178, 'EAC_RGBA8', 'etc2-rgba8unorm', 16], [179, 'EAC_RGBA8_sRGB', 'etc2-rgba8unorm-srgb', 16], [180, 'ETC2_RGB8', 'etc2-rgb8unorm', 8], [181, 'ETC2_RGB8_sRGB', 'etc2-rgb8unorm-srgb', 8],
  [182, 'ETC2_RGB8A1', 'etc2-rgb8a1unorm', 8], [183, 'ETC2_RGB8A1_sRGB', 'etc2-rgb8a1unorm-srgb', 8]].forEach(([v, n, g, b]) => comp(v, n, g, b, [4, 4], ETC));
['4x4', '5x4', '5x5', '6x5', '6x6', null, '8x5', '8x6', '8x8', '10x5', '10x6', '10x8', '10x10', '12x10', '12x12'].forEach((d, i) => {
  if (!d) return;
  const block = d.split('x').map(Number);
  comp(186 + i, `ASTC_${d}_sRGB`, `astc-${d}-unorm-srgb`, 16, block, ASTC);
  comp(204 + i, `ASTC_${d}_LDR`, `astc-${d}-unorm`, 16, block, ASTC);
  FORMATS[222 + i] = [`ASTC_${d}_HDR`, null, 16, { block, no: 'ASTC HDR: WebGPU has only the LDR profile' }];
});

const HOST_BYTES = { r16float: 2, rg16float: 4, rgba16float: 8 };
// what a host with these features does with a format: { name, webgpu, bytes, hostBytes, block, render, store, depth, aspect, up, down } or { name, reason }
export function resolveFormat(value, features) {
  const f = FORMATS[value];
  if (!f) return { name: `MTLPixelFormat ${value}`, reason: value >= 500 && value < 600 ? 'a YCbCr (video) format: not written for this host' : 'not a format of Metal.framework\'s header (private or reserved)' };
  const [name, webgpu, bytes, o] = f, has = (x) => x === true || (typeof x === 'string' && features.has(x));
  if (o.no) return { name, reason: o.no };
  if (o.need && !features.has(o.need)) {
    if (!o.alt) return { name, reason: `needs WebGPU's ${o.need}, which this host has not` };
    const a = o.alt;
    return { name, webgpu: a.webgpu, bytes, hostBytes: HOST_BYTES[a.webgpu], block: [1, 1], render: a.render, store: a.webgpu === 'rgba16float' || has(T1), up: a.up, down: a.down, lossy: true };
  }
  return { name, webgpu, bytes, hostBytes: bytes, block: o.block ?? [1, 1], render: has(o.render), store: has(o.store), depth: !!o.depth, aspect: o.aspect, up: o.up, down: o.down,
    filterCopy: /16(u|s)norm$/.test(webgpu) };   // what WebGPU does not filter though Metal does: sampled from a float copy (gpu.ts filterable)
}
// the features the table can use, for requestDevice
export const FORMAT_FEATURES = ['float32-filterable', 'float32-blendable', 'bgra8unorm-storage', 'depth32float-stencil8', 'rg11b10ufloat-renderable', T1, 'texture-formats-tier2', BC, ETC, ASTC];
