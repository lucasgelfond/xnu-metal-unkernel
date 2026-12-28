// The host GPU for the guest's Metal (gpu/metal2webgpu): replays the command
// batches the guest's Metal plugin encodes (gpu/metal2webgpu/guest/m2w_proto.h)
// on WebGPU: navigator.gpu in the page, an off-the-shelf WebGPU under Node
// (Dawn's `webgpu` npm package). Shaders: the guest sends its metallibs (AIR);
// AirWgsl (an optional, separately built wasm: gpu/metal2webgpu/airwgsl-js)
// compiles each pipeline variant to WGSL when a draw or dispatch uses it.
//
//   const g = await createGpu({ gpu, memory: () => mem.buffer, airwgsl: wasmBytes, log });
//   createKernel({ ..., gpu: g })     // XNUWasmGPU's doorbell calls g.submit(haddr, len, arena, seq)
//
// The display: a swap of an IOSurface the guest's Metal rendered (a texture backed by that memory) is shown from
// the texture itself (g.present, host/kernel.ts fb_present_surface): on `canvas` (an OffscreenCanvas, WebGPU
// context) and/or to `onPixels(bgra, w, h)` (read back, at most every `pixelsMs`; Node's PNG). Such scanout
// textures then stay on the GPU: no copy back to guest memory after a draw, no upload from it before one
// (env XNU_GPU_SCANOUT_READBACK=1 keeps both, for guests that read their surfaces with the CPU).
//
// Guest memory is this wasm memory: commands and buffers are read in place,
// readbacks written straight back, and done_seq in the arena's header tells
// the guest a batch is complete. Batches run in order, one at a time.

import { FrameRate } from './framerate.ts';
import { saveGpu, loadGpu, gpuCensus } from './gpustate.ts';
import { resolveFormat, FORMAT_FEATURES } from './formats.ts';

// work that cannot be done as asked: kind names the class (format, lifetime, hazard, binding, shader, pipeline, command, webgpu)
class Drop extends Error { kind: string; constructor(kind: string, message: string) { super(message); this.kind = kind; } }
// GPUTextureFormats that differ in sRGB only: a view may take the other one
const sibling = (f) => (f.endsWith('-srgb') ? f.slice(0, -5) : /^(rgba8unorm|bgra8unorm|bc[1237]-rgba-unorm|etc2-rgba8unorm|etc2-rgb8unorm|etc2-rgb8a1unorm|astc-\d+x\d+-unorm)$/.test(f) ? `${f}-srgb` : null);
const base64 = (b) => btoa(Array.from(b as Uint8Array, (x: number) => String.fromCharCode(x)).join(''));
const RETIRE = 8;   // batches a released object stays resolvable for work recorded before its release
const overlap = (a, an, b, bn) => a < b + bn && b < a + an;

const OP = {
  BUFFER_NEW: 1, OBJECT_FREE: 2, TEXTURE_NEW: 3, TEXTURE_VIEW: 5, TEXTURE_WRITE: 6, TEXTURE_READ: 7, SAMPLER_NEW: 8,
  LIBRARY_NEW: 9, FUNCTION_NEW: 10, COMPUTE_PIPELINE_NEW: 11, RENDER_PIPELINE_NEW: 12, DEPTH_STENCIL_NEW: 13, LIBRARY_DATA: 14, NOTE: 15,
  FUNCTION_ARGUMENTS: 16,
  RENDER_BEGIN: 20, SET_RENDER_PIPELINE: 21, SET_BUFFER: 22, SET_BYTES: 23, SET_TEXTURE: 24, SET_SAMPLER: 25,
  SET_VIEWPORT: 26, SET_SCISSOR: 27, DRAW: 28, DRAW_INDEXED: 29, RENDER_END: 30, SET_CULL: 31, SET_WINDING: 32,
  SET_DEPTH_STENCIL: 33, SET_BLEND_COLOR: 34, SET_STENCIL_REFERENCE: 35,
  COMPUTE_BEGIN: 40, SET_COMPUTE_PIPELINE: 41, DISPATCH_THREADS: 42, DISPATCH_GROUPS: 43, COMPUTE_END: 44,
  SET_THREADGROUP_MEMORY: 45,
  BLIT_FILL: 50, BLIT_B2B: 51, BLIT_B2T: 52, BLIT_T2B: 53, BLIT_T2T: 54, GENERATE_MIPMAPS: 55,
};
const STAGES = ['vertex', 'fragment', 'kernel'];
const SLOTS = 128;   // elements of an argument buffer's array (airwgsl::passes::arguments::SLOTS)
const MAGIC = 0x4757324d;

const BLEND_FACTOR = ['zero', 'one', 'src', 'one-minus-src', 'src-alpha', 'one-minus-src-alpha', 'dst', 'one-minus-dst',
  'dst-alpha', 'one-minus-dst-alpha', 'src-alpha-saturated', 'constant', 'one-minus-constant', 'constant', 'one-minus-constant', 'src1', 'one-minus-src1', 'src1-alpha', 'one-minus-src1-alpha'];
const STENCIL_OP = ['keep', 'zero', 'replace', 'increment-clamp', 'decrement-clamp', 'invert', 'increment-wrap', 'decrement-wrap'];
const BLEND_OP = ['add', 'subtract', 'reverse-subtract', 'min', 'max'];
const TOPOLOGY = ['point-list', 'line-list', 'line-strip', 'triangle-list', 'triangle-strip'];
const TOPOLOGY_CLASS = [1, 2, 2, 3, 3];   // MTLPrimitiveTopologyClass of each MTLPrimitiveType
const ADDRESS = ['clamp-to-edge', 'mirror-repeat', 'repeat', 'mirror-repeat', 'clamp-to-edge', 'clamp-to-edge'];
const COMPARE = ['never', 'less', 'equal', 'less-equal', 'greater', 'not-equal', 'greater-equal', 'always'];
const CULL = ['none', 'front', 'back'];
const align = (n, a) => Math.ceil(n / a) * a;

// a 64-bit FNV-1a of bytes (two 32-bit lanes), hex: cache keys (sync, unlike crypto.subtle)
const enc = new TextEncoder(), dec = new TextDecoder();
export function hash64(u8) {
  let a = 0x811c9dc5, b = 0xcbf29ce4;
  for (let i = 0; i < u8.length; i++) {
    a = Math.imul(a ^ u8[i], 0x01000193) >>> 0;
    b = Math.imul(b ^ u8[i] ^ (a >>> 13), 0x01000193) >>> 0;
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}

// the attachment's format and MTLDepthStencilState (null: none set, all passes and nothing is written) as WebGPU's state
function depthStencilState({ format, ds, use = { depth: true, stencil: true } }) {
  const hasDepth = format !== 'stencil8' && use.depth, hasStencil = format.includes('stencil') && use.stencil;
  const face = (f) => (f ? { compare: f.compare, failOp: f.failOp, depthFailOp: f.depthFailOp, passOp: f.passOp } : undefined);
  const m = ds?.front ?? ds?.back;
  return { format, depthWriteEnabled: hasDepth && !!ds?.write, depthCompare: hasDepth ? ds?.compare ?? 'always' : 'always',
    ...(hasStencil && m ? { stencilFront: face(ds.front), stencilBack: face(ds.back), stencilReadMask: m.rmask, stencilWriteMask: m.wmask } : {}) };
}
// the fixed-function state beyond the shaders (targets, blending, depth, topology, cull)
export function renderState(colors, { fmts = [], prim, samples, cull, front, depth, features = new Set(), index = null }) {   // index: an indexed strip's format
  const targets = colors.map((col, i) => {
    if (!col.pixel_format) return null;   // MTLPixelFormatInvalid: an unused slot
    // MTLColorWriteMask: red 8, green 4, blue 2, alpha 1; GPUColorWrite: red 1, green 2, blue 4, alpha 8
    const m = col.write_mask, t: Record<string, any> = { format: resolveFormat(col.pixel_format, features).webgpu ?? fmts[i] ?? 'bgra8unorm',
      writeMask: (m & 8 ? 1 : 0) | (m & 4 ? 2 : 0) | (m & 2 ? 4 : 0) | (m & 1 ? 8 : 0) };
    if (col.blending) t.blend = {
      color: { operation: BLEND_OP[col.rgb_op], srcFactor: BLEND_FACTOR[col.src_rgb], dstFactor: BLEND_FACTOR[col.dst_rgb] },
      alpha: { operation: BLEND_OP[col.alpha_op], srcFactor: BLEND_FACTOR[col.src_alpha], dstFactor: BLEND_FACTOR[col.dst_alpha] } };
    return t;
  });
  while (targets.length && targets[targets.length - 1] === null) targets.pop();
  return { primitive: { topology: TOPOLOGY[prim] ?? 'triangle-list', cullMode: cull, frontFace: front, ...(index ? { stripIndexFormat: index } : {}) }, multisample: { count: samples || 1 },
    depthStencil: depth ? depthStencilState(depth) : null, targets };
}

// what a translation depends on of the host: the features, WGSL language features and limits the translator reads (AirWgsl's sources:
// tests/gpu/pack.test.ts checks that it reads no other), so that hosts that differ in others share translations
export const HOST_FACTS = {
  features: ['clip-distances', 'dual-source-blending', 'shader-f16', 'subgroups', 'texture-component-swizzle', ...FORMAT_FEATURES],
  wgsl: ['subgroup_id'],
  // each with the most that is asked of it: Metal's tables, this guest's threadgroups (256, 256, 64), what Chrome gives where more is of no use
  limits: { maxStorageBuffersPerShaderStage: 31, maxStorageBuffersInVertexStage: 31, maxStorageBuffersInFragmentStage: 31, maxStorageTexturesPerShaderStage: 128,
    maxStorageTexturesInVertexStage: 128, maxStorageTexturesInFragmentStage: 128, maxComputeWorkgroupSizeX: 1024, maxComputeWorkgroupSizeY: 1024, maxComputeWorkgroupSizeZ: 64,
    maxComputeInvocationsPerWorkgroup: 1024, maxComputeWorkgroupStorageSize: 32768, maxBindGroups: 4, maxInterStageShaderVariables: 28, maxUniformBufferBindingSize: 65536 },
};
export const hostFacts = ({ features, wgsl_language_features, limits }) => ({
  features: HOST_FACTS.features.filter((f) => features.includes(f)).sort(), wgsl_language_features: HOST_FACTS.wgsl.filter((f) => wgsl_language_features.includes(f)),
  limits: Object.fromEntries(Object.entries(HOST_FACTS.limits).filter(([k]) => limits[k] !== undefined).map(([k, most]) => [k, Math.min(limits[k], most)])),
});
// a request's bindings by slot: the order the application set them in changes no translation, and would be another key
export function sortBindings(bindings) {
  for (const b of bindings) { b.buffers.sort((x, y) => x - y); b.textures.sort((x, y) => x.index - y.index); b.samplers.sort((x, y) => x.index - y.index); }
  return bindings;
}
// the translation cache's key: the translator build, the request (JSON bytes) and the AIR modules it names
export const translationKey = (awHash, reqBytes, blob) => `${awHash}-${hash64(reqBytes)}-${hash64(blob)}-${blob.length}`;

// cache: { get(key) -> string | undefined (synchronous), set(key, string) } for shader translations, persistent
// across runs (Node: a directory, nodeShaderCache; the page: IndexedDB loaded up front, web/worker.ts)
export async function createGpu({ gpu, memory, airwgsl = null, log = (() => {}) as (...a: any[]) => void, env = {} as Record<string, any>, onFrame = null, canvas = null, onPresent = null,
  onPixels = null, pixelsMs = 1000, cache = null }: Record<string, any>) {
  const adapter = await gpu.requestAdapter();
  if (!adapter) throw new Error('no WebGPU adapter');
  const want = ['shader-f16', 'dual-source-blending', 'subgroups', ...FORMAT_FEATURES];
  const without = new Set((env.XNU_GPU_WITHOUT ?? '').split(','));   // tests: a host without some features
  // SIMD-groups are subgroups where those are 32 wide, the width the guest's pipelines state: Apple silicon's are (4 is the least it says it
  // may have); elsewhere only if the adapter has no other
  const ai = adapter.info ?? {}, simd = ai.subgroupMaxSize === 32 && (ai.subgroupMinSize === 32 || ai.vendor === 'apple');
  const requiredFeatures = want.filter((f) => adapter.features.has(f) && !without.has(f) && (f !== 'subgroups' || simd));
  // the adapter's own limits (Metal's are higher than WebGPU's defaults: color bytes per sample, bindings, buffer sizes)
  const requiredLimits = {};
  for (const k in adapter.limits) if (typeof adapter.limits[k] === 'number') requiredLimits[k] = adapter.limits[k];
  const device = await adapter.requestDevice({ requiredFeatures, requiredLimits });
  const wgslFeatures = [...(gpu.wgslLanguageFeatures ?? [])].sort(), deviceLimits = requiredLimits;
  const facts = hostFacts({ features: [...device.features], wgsl_language_features: wgslFeatures, limits: deviceLimits });
  const queue = device.queue, features = new Set(device.features);
  const formatMap = new Map(), formatOf = (v) => { let f = formatMap.get(v); if (!f) formatMap.set(v, f = resolveFormat(v, features)); return f; };
  const trace = !!env.XNU_GPU_TRACE;
  device.addEventListener?.('uncapturederror', (e) => log(`[gpu] WebGPU error: ${e.error?.message}`));
  const info = adapter.info ?? {};
  log(`[gpu] host GPU: ${info.vendor ?? '?'} ${info.architecture ?? ''} ${info.description ?? ''} (features ${requiredFeatures.join(' ')})`);
  const GU = globalThis.GPUBufferUsage, TU = globalThis.GPUTextureUsage, MM = globalThis.GPUMapMode;

  // AirWgsl (JSON C ABI): metallib function lists and pipeline compiles
  let aw = null;
  const awHash = airwgsl && !(airwgsl instanceof WebAssembly.Module) ? hash64(airwgsl) : 'module';
  const cacheGet = (k) => { try { const v = cache.get(k); return v ? JSON.parse(v) : null; } catch { return null; } };
  if (airwgsl) {
    const inst: any = await WebAssembly.instantiate(airwgsl instanceof WebAssembly.Module ? airwgsl : await WebAssembly.compile(airwgsl), {});
    aw = (inst.instance ?? inst).exports;
  }
  const awCall = (fn, ...bufs) => {
    const ptrs = bufs.map((u8) => { const p = aw.m2w_alloc(u8.length); new Uint8Array(aw.memory.buffer, Number(p), u8.length).set(u8); return [p, u8.length]; });
    aw[fn](...ptrs.flat());
    const out = JSON.parse(dec.decode(new Uint8Array(aw.memory.buffer, aw.m2w_result_ptr(), aw.m2w_result_len())));
    for (const [p, n] of ptrs) aw.m2w_free(p, n);
    return out;
  };

  // what AirWgsl may take the host's f32 arithmetic for: a self-test of its rounding (AirWgsl's num::selftest) on this
  // device. Passed: native arithmetic and the host's fast math (exp, powr, sqrt, half conversions) for fast-math AIR;
  // not passed, an older module or XNU_GPU_MATH=exact: the integer soft-float library, exact and slow to compile
  let math = null;
  if (aw?.m2w_probe && env.XNU_GPU_MATH !== 'exact') {
    try {
      const t0 = performance.now(), probe = awCall('m2w_probe'), input = new Uint32Array(probe.input);
      const buf = (size, usage) => device.createBuffer({ size, usage });
      const a = buf(input.byteLength, GU.STORAGE | GU.COPY_DST), b = buf(probe.cases * 4, GU.STORAGE | GU.COPY_SRC), c = buf(probe.cases * 4, GU.COPY_DST | GU.MAP_READ);
      queue.writeBuffer(a, 0, input);
      const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: device.createShaderModule({ code: probe.wgsl }), entryPoint: 'main' } });
      const e = device.createCommandEncoder(), p = e.beginComputePass();
      p.setPipeline(pipeline);
      p.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: a } }, { binding: 1, resource: { buffer: b } }] }));
      p.dispatchWorkgroups(Math.ceil(probe.cases / 64)); p.end();
      e.copyBufferToBuffer(b, 0, c, 0, probe.cases * 4);
      queue.submit([e.finish()]);
      await c.mapAsync(MM.READ);
      const v = awCall('m2w_probe_result', new Uint8Array(c.getMappedRange().slice(0)));
      for (const x of [a, b, c]) x.destroy();
      math = v.math;
      log(`[gpu] host arithmetic: ${math ?? 'soft float'} (${v.evidence}; ${(performance.now() - t0).toFixed(0)} ms)`);
    } catch (e) { log(`[gpu] host arithmetic: soft float (the self-test failed: ${e.message})`); }
  }

  // a sampler from MTLSamplerDescriptor's values
  // MTLSamplerMipFilterNotMipmapped (0) is level 0 only, and the level still chooses between the min and mag filters: WebGPU has no
  // such mode, levels up to 0.25 rounded to the nearest are it. compare: null, for a sampler that does not
  const samplerDesc = ({ min, mag, mip, address: [u, v, w], aniso, compare, lodMin, lodMax, type }) => {
    const soft = aniso > 1 && type === 'filtering';   // (anisotropic is linear, in Metal, whatever the filters)
    const d: Record<string, any> = { minFilter: min || soft ? 'linear' : 'nearest', magFilter: mag || soft ? 'linear' : 'nearest', mipmapFilter: mip === 2 ? 'linear' : 'nearest',
      addressModeU: ADDRESS[u], addressModeV: ADDRESS[v], addressModeW: ADDRESS[w], lodMinClamp: lodMin, lodMaxClamp: Math.min(lodMax, 32),
      maxAnisotropy: Math.max(1, Math.min(aniso, 16)) };
    if (!mip) {
      const a = d.maxAnisotropy > 1;
      if (a) d.mipmapFilter = 'linear';
      d.lodMaxClamp = Math.min(d.lodMaxClamp, a ? 0 : 0.25); d.lodMinClamp = Math.min(d.lodMinClamp, d.lodMaxClamp);
    }
    if (d.maxAnisotropy > 1 && (d.minFilter !== 'linear' || d.magFilter !== 'linear' || d.mipmapFilter !== 'linear')) d.maxAnisotropy = 1;
    if (compare !== null && compare !== undefined) d.compare = COMPARE[compare];
    return d;
  };
  // a sampler as a binding of the shader's type wants it (a Metal sampler has a compare function whether it is used to compare or not)
  const samplerOf = (o, type) => (type === 'comparison' ? (o.comparing ??= device.createSampler(samplerDesc({ ...o.state, type }))) : ((o.plain ??= {})[type] ??= device.createSampler(samplerDesc({ ...o.state, compare: null, type }))));

  const libraries = new Map();   // libKey -> { bytes, r: AirWgsl's function list }
  const libKey = (b) => {
    const w = new Uint32Array(b.buffer, b.byteOffset, b.byteLength >> 2);
    let x = 0x811c9dc5, y = 0x9747b28c;
    for (let i = 0; i < w.length; i++) { x = Math.imul(x ^ w[i], 0x01000193); y = Math.imul(y ^ w[i] ^ (x >>> 15), 0x5bd1e995); }
    for (let i = w.length * 4; i < b.length; i++) x = Math.imul(x ^ b[i], 0x01000193);
    return `${b.length}-${x >>> 0}-${y >>> 0}`;
  };
  const ended = [];              // the reports of processes whose arena another one has now
  const arenas = new Map();   // arena haddr -> { objects, who, counts }
  let cur = null;             // the batch being replayed: { useBuffer, useTexture, markWritten, written, destroyLater }
  let chain = Promise.resolve();
  const stats: Record<string, any> = { librariesShared: 0, refusals: 0, memoHits: 0, cacheHits: 0, cacheMisses: 0, translateMs: 0, pipelineMs: 0, pipelines: 0, pipelineMax: 0, pipelineErrors: 0, pipelineWaits: 0, pipelineWaitMs: 0, warmed: 0, batches: 0, readbackBatches: 0, commands: 0, draws: 0, dispatches: 0, compiles: 0, ms: 0, upBytes: 0, downBytes: 0, waitMs: 0, detCpuSyncs: 0, detCpuTorn: 0 };
  let inflight = 0;   // batches queued or waiting on a readback
  let mirrorSeq = 0;  // order of whole-texture copies back into surfaces (scanoutTexture)
  const keepScanout = !!env.XNU_GPU_SCANOUT_READBACK;
  stats.presents = 0; stats.presentMs = 0; stats.scanoutSkips = 0; stats.partialWriteBacks = 0; stats.compared = 0; stats.upBuffer = 0; stats.upRuns = 0; stats.upTransient = 0; stats.upTexture = 0; stats.upLibrary = 0; stats.upSkipped = 0; stats.asides = 0; stats.cpuUploads = 0; stats.cpuReadbacks = 0; stats.cpuMerges = 0; stats.syncs = 0; stats.hazardSplits = 0; stats.mipmaps = 0; stats.filterCopies = 0; stats.memoryRefused = 0; stats.castCopies = 0; stats.unbound = 0;
  let ctx = null;
  if (canvas) {
    ctx = canvas.getContext('webgpu');
    ctx.configure({ device, format: 'bgra8unorm', usage: globalThis.GPUTextureUsage.RENDER_ATTACHMENT | globalThis.GPUTextureUsage.COPY_DST,
      alphaMode: 'opaque' });
  }

  const u8 = () => new Uint8Array(memory());
  // guest bytes as their own small buffer: WebGPU bindings (Dawn's under Node) take offsets into a
  // memory64 buffer above 4 GiB badly (a crash), so uploads copy the range first
  const dv = () => new DataView(memory());
  // ---- guest memory. Only what the kernel says is wired and whose: arenas (one process's) and live IOSurfaces, each at one
  // kernel address for its life (XNUWasmGPU.cpp, XNUWasmIOSurface.cpp: gpu_submit with arena 0; seq 2 an arena, 1 a surface, 0
  // gone, called before the memory can be anything else). Any other address is of a page that moves or is given to someone
  // else at any time (wasm_pmap.c). Every read and write below goes through these, and is checked when it happens, not when
  // it was recorded: a read-back arrives after its batch, when the memory may be gone.
  const ranges = new Map();   // address -> { len, kind }
  const owned = (st, h, n) => {
    if (st?.dead || !(n >= 0) || !Number.isSafeInteger(h) || h < 0) return false;
    if (st && h >= st.at) { const a = ranges.get(st.at); if (a?.kind === 2 && h + n <= st.at + a.len) return true; }
    for (const [a, x] of ranges) if ((x.kind === 1 || (x.kind === 3 && x.of === st?.at)) && h >= a && h + n <= a + x.len) return true;   // a surface, or a segment more of its arena
    return false;
  };
  const inSurface = (h) => { for (const [a, x] of ranges) if (x.kind === 1 && h >= a && h < a + x.len) return true; return false; };
  const need = (st, h, n, what) => { if (!owned(st, h, n)) { stats.memoryRefused++; throw new Drop('memory', `${what}: 0x${h.toString(16)}+${n} is ${st.dead ? 'of a process that is gone' : 'not in the arena or a live surface'}`); } };
  // as their own small buffer: WebGPU bindings (Dawn's under Node) take offsets into a memory64 buffer above 4 GiB badly
  const bytes = (st, h, n, what) => { need(st, h, n, what); stats.upBytes += n; return new Uint8Array(memory(), h, n).slice(); };
  // false: not written (counted). parts: [[address, bytes]], all or none
  function writeParts(st, parts, what) {
    for (const [h, b] of parts) if (!owned(st, h, b.length)) {
      stats.memoryRefused++;
      if (!st) { log(`[gpu] ${what}: 0x${h.toString(16)}+${b.length} is not in a live surface: not written`); return false; }
      dropped(st, 'memory', `${what}: 0x${h.toString(16)}+${b.length} ${st.dead ? 'of a process that is gone' : 'is not in the arena or a live surface'}: not written`);
      return false;
    }
    const m = u8(); for (const [h, b] of parts) m.set(b, h);
    return true;
  }
  const write = (st, h, b, what) => writeParts(st, [[h, b]], what);
  // a texture's level 0 as it was last uploaded, for textures uploaded whole again and again (windows' surfaces): only rows that differ from it
  // go up, as rectangles. It holds while nothing else wrote the texture (t.ver). Returns whether the upload is done with
  const SHADOWS = 128 << 20, shadows = new Set();   // (oldest first)
  let shadowBytes = 0;
  const dropShadow = (t) => { if (t.sh) { shadowBytes -= t.sh.data.length; t.sh = null; shadows.delete(t); } };
  function shadowed(st, t, x, y, w, hh, from, bpr) {
    const F = t.F, B = F.bytes, row = t.w * B, whole = !x && !y && w === t.w && hh === t.h;
    if (wholeUploads || F.up || F.block[0] !== 1 || t.depth || t.type === 7 || t.gd !== 1 || bpr < w * B) return false;
    const n = bpr * (hh - 1) + w * B;
    const at = (r) => (y + r) * row + x * B;
    if (!t.sh || t.sh.ver !== t.ver) {
      // (a first whole upload may be the only one; from the second on it is kept)
      if (!whole || (!t.sh && !(t.wholes = (t.wholes ?? 0) + 1, t.wholes > 1)) || row * hh > SHADOWS / 2) return false;
      need(st, from, n, `${t.what} from memory`);
      if (!t.sh) { t.sh = { data: new Uint8Array(row * hh), ver: -1 }; shadowBytes += row * hh; }
      shadows.delete(t); shadows.add(t);
      for (const o of shadows) { if (shadowBytes <= SHADOWS) break; if (o !== t) dropShadow(o); }
      const m = u8(); for (let r = 0; r < hh; r++) t.sh.data.set(m.subarray(from + r * bpr, from + r * bpr + row), r * row);
      queue.writeTexture({ texture: t.gpu }, t.sh.data, { bytesPerRow: row, rowsPerImage: hh }, [w, hh, 1]);
      stats.upBytes += row * hh; stats.upTexture += row * hh; t.sh.ver = ++t.ver;
      return true;
    }
    need(st, from, n, `${t.what} from memory`);
    shadows.delete(t); shadows.add(t);
    stats.compared += w * B * hh;
    let y0 = -1, y1 = 0, a0 = 0, a1 = 0, any = false;
    const send = () => {
      const m = u8(), px0 = Math.floor(a0 / B), px1 = Math.ceil(a1 / B), c = px1 - px0;
      for (let r = y0; r <= y1; r++) t.sh.data.set(m.subarray(from + r * bpr + px0 * B, from + r * bpr + px1 * B), at(r) + px0 * B);
      queue.writeTexture({ texture: t.gpu, origin: [x + px0, y + y0] }, t.sh.data, { offset: at(y0) + px0 * B, bytesPerRow: row, rowsPerImage: t.h }, [c, y1 - y0 + 1, 1]);
      stats.upBytes += c * B * (y1 - y0 + 1); stats.upTexture += c * B * (y1 - y0 + 1); stats.upRuns++; any = true;
    };
    for (let r = 0; r < hh; r++) {
      let lo = -1, hi = 0;
      changed(from + r * bpr, t.sh.data, at(r), w * B, Infinity, (a, z) => { lo = a - at(r); hi = z - at(r); });
      if (lo < 0) continue;
      if (y0 >= 0 && r - y1 > 8) { send(); y0 = -1; }
      if (y0 < 0) { y0 = r; a0 = lo; a1 = hi; } else { a0 = Math.min(a0, lo); a1 = Math.max(a1, hi); }
      y1 = r;
    }
    if (y0 >= 0) send();
    if (any) t.sh.ver = ++t.ver; else stats.upSkipped++;
    return true;
  }
  // the runs where memory at h differs from what[at...], n bytes; runs less than `gap` apart are one: run(first, end), in what's offsets
  const wholeUploads = env.XNU_GPU_UPLOAD === 'whole';   // tests: everything again, as before
  function changed(h, what, at, n, gap, run) {
    const m = memory(); let i = 0, first = -1, last = 0;
    const hit = (a, z) => { if (first >= 0 && a - last > gap) { run(at + first, at + last); first = -1; } if (first < 0) first = a; last = z; };
    if (((h | at | what.byteOffset) & 3) === 0) {
      const w = n >> 2, A = new Uint32Array(m, h, w), B = new Uint32Array(what.buffer, what.byteOffset + at, w), w8 = w & ~15;
      for (; i < w8; i += 16) {
        if (((A[i] ^ B[i]) | (A[i + 1] ^ B[i + 1]) | (A[i + 2] ^ B[i + 2]) | (A[i + 3] ^ B[i + 3]) | (A[i + 4] ^ B[i + 4]) | (A[i + 5] ^ B[i + 5]) | (A[i + 6] ^ B[i + 6]) | (A[i + 7] ^ B[i + 7]) |
          (A[i + 8] ^ B[i + 8]) | (A[i + 9] ^ B[i + 9]) | (A[i + 10] ^ B[i + 10]) | (A[i + 11] ^ B[i + 11]) | (A[i + 12] ^ B[i + 12]) | (A[i + 13] ^ B[i + 13]) | (A[i + 14] ^ B[i + 14]) | (A[i + 15] ^ B[i + 15])) !== 0) hit(i * 4, i * 4 + 64);
      }
      i *= 4;
    }
    const A = new Uint8Array(m, h, n);
    for (; i < n; i++) if (A[i] !== what[at + i]) hit(i, i + 1);
    if (first >= 0) run(at + first, at + last);
  }
  // XNU_GPU_CAPTURE=NAME (or a pid): what that process's batches do to big textures, and the batches with their buffers' contents. Per copy of a
  // texture of 1024 or more: which of its 512x512 tiles have anything but zeros ('#' much, '+' some, '.' none), by rows
  const capture = env.XNU_GPU_CAPTURE, captured = (st) => !!capture && (st.who.startsWith(`${capture} `) || st.who.includes(` ${capture} `));
  let captures = 0, capturedBytes = 0;
  function tiles(h, w, hh, bpr, B) {
    const m = u8(), out = [];
    for (let y = 0; y < hh; y += 512) { let row = ''; for (let x = 0; x < w; x += 512) { let n = 0, k = 0; for (let j = y; j < Math.min(hh, y + 512); j += 16) for (let i = x; i < Math.min(w, x + 512); i += 16) { k++; for (let b = 0; b < B; b++) if (m[h + j * bpr + i * B + b]) { n++; break; } } row += n > k / 2 ? '#' : n ? '+' : '.'; } out.push(row); }
    return out.join('/');
  }
  const captureCopy = (st, what, t, h, w, hh, bpr) => { if (w >= 1024 && hh >= 512 && owned(st, h, bpr * (hh - 1) + w * t.F.bytes)) log(`[gpu] capture ${st.who}: ${what} texture ${t.what} ${inSurface(h) ? 'surface' : 'arena'} 0x${h.toString(16)} bpr ${bpr}: ${tiles(h, w, hh, bpr, t.F.bytes)}`); };
  // the kernel's word on a range
  function memoryRange(h, len, kind) {
    for (const [a, x] of [...ranges]) if (kind === 0 ? a === h : h < a + x.len && a < h + len) gone(a, x);
    if (kind) ranges.set(h, { len, kind: kind % 256, of: Math.floor(kind / 256) });   // (3: a segment of the arena at `of`)
  }
  function gone(a, x) {
    ranges.delete(a);
    if (x.kind === 2) {   // a process's end: nothing recorded for it is written, nothing queued runs, its objects go
      const st = arenas.get(a);
      if (!st) return;
      st.dead = true; arenas.delete(a);
      for (const [b, y] of [...ranges]) if (y.kind === 3 && y.of === a) ranges.delete(b);
      ended.push({ who: st.who, n: st.n, problems: st.problems, notes: st.notes, drops: st.drops });
      if (latest && [...st.objects.values()].includes(latest)) latest = null;
      const free = () => { for (const o of [...st.objects.values(), ...st.retired.values()]) if (o.kind === 'texture' || o.kind === 'buffer') { o.gpu?.destroy(); dropShadow(o); o.filt?.tex.destroy(); } st.objects.clear(); st.retired.clear(); };
      if (inflight) chain = chain.finally(free); else free();   // (what is in flight still reads them)
      return;
    }
    for (const st of arenas.values()) for (const o of st.objects.values()) {   // a surface's textures: no memory behind them any more
      const m = o.mirror?.h ?? o.backing?.h;
      if (o.kind === 'texture' && m >= a && m < a + x.len) { o.mirror = null; o.shadow = null; o.held = null; o.gpuNewer = false; o.memNewer = false; }
    }
  }

  // what a process ran into: logged once, then counted (report)
  function tell(st, kind, msg) {
    const m = st[kind], n = (m.get(msg) ?? 0) + 1;
    m.set(msg, n);
    if (n === 1) log(`[gpu] ${st.who}: ${msg}`);
  }
  const newArena = (a) => ({ at: a, dead: false, aside: false, later: [], objects: new Map(), retired: new Map(), gone: new Map(), drops: new Map(), batch: 0, who: `arena 0x${a.toString(16)}`, problems: new Map(), notes: new Map(), unbound: new Map(),
    n: { batches: 0, commands: 0, draws: 0, dispatches: 0, droppedDraws: 0, droppedDispatches: 0, droppedBatches: 0 } });
  // every piece of work that was not done, or not as asked: by process and kind; the first of each with its whole batch
  function dropped(st, kind, message, what = null) {
    const d = st.drops.get(kind) ?? { count: 0, first: message };
    st.drops.set(kind, d);
    if (++d.count === 1 && what) {
      try {
        cache?.keepDrop?.(`${st.who.replace(/[^\w]+/g, '-')}-${kind}`, JSON.stringify({ process: st.who, kind, message, ...what(),
          objects: [...st.objects].map(([id, o]) => ({ id, kind: o.kind, what: o.what, made: o.made, ...(o.raw ? { command: base64(o.raw) } : {}) })) }));   // (the command that made it, for a replay)
      } catch (e) { log(`[gpu] keepDrop: ${e.message}`); }
    }
  }
  function drops() {
    const byKind = {}, byProcess = {};
    for (const st of [...ended, ...arenas.values()]) for (const [k, d] of st.drops) {
      byKind[k] = (byKind[k] ?? 0) + d.count;
      (byProcess[st.who] ??= {})[k] = { count: d.count, first: d.first.slice(0, 200) };
    }
    return { byKind, byProcess };
  }
  // per process: what ran, what was refused, dropped or not implemented
  function report() {
    const out = [];
    for (const st of [...ended, ...arenas.values()]) {
      out.push(`[gpu] report: ${st.who}: ${JSON.stringify(st.n)}`);
      if (st.drops.size) out.push(`[gpu] report:   drops: ${[...st.drops].map(([k, d]) => `${k} ${d.count}`).join(', ')}`);
      if (st.unbound?.size) out.push(`[gpu] report:   unbound (zeros, as Metal): ${[...st.unbound].sort((x, y) => y[1] - x[1]).slice(0, 6).map(([k2, n2]) => `${k2} x${n2}`).join(', ')}`);
      for (const k of ['problems', 'notes']) for (const [m, c] of st[k]) out.push(`[gpu] report:   ${k === 'notes' ? 'note' : 'problem'} x${c}: ${m.slice(0, 260)}`);
    }
    return out.join('\n');
  }
  function fail(st, arena, msg) {
    tell(st, 'problems', msg);
    if (!owned(st, arena, 512) || dv().getUint32(arena, true) !== MAGIC) return;
    const v = dv(), b = enc.encode(msg.slice(0, 440)).subarray(0, 440), text = new Uint8Array(b.length + 1); text.set(b);
    v.setBigUint64(arena + 24, v.getBigUint64(arena + 24, true) + 1n, true);
    write(st, arena + 64, text, 'the last error');
  }

  // an object's end: a texture's GPU memory goes when neither it nor a view of it is left
  function release(o) {
    if (o.kind === 'view') { if (!o.refused) unref(o.parent); } else if (o.kind === 'texture') { if (!o.refused || o.gpu) unref(o); } else o.gpu?.destroy?.();
  }
  const unref = (t) => { if (--t.refs === 0) { t.gpu?.destroy(); dropShadow(t); t.filt?.tex.destroy(); if (t.castOf) { t.castOf.base.casts.delete(t); unref(t.castOf.base); } } };
  // what a pipeline variant's layout makes of the bound arguments: which texture parts and buffers, read or written
  function usesOf(v, bind) {
    const tex = [], buf = [];
    for (const g of v.r.layout) for (const e of g.entries) {
      const src = e.source, B = bind[STAGES.indexOf(src.stage)];
      if (src.kind === 'buffer') { const b = B?.buffers.get(src.index); if (b?.buf.kind === 'buffer') buf.push({ b: b.buf, write: e.resource.type === 'storage' }); }
      else if (src.kind === 'texture' || src.kind === 'texture_level') {
        const t = B?.textures.get(src.index);
        if (!t) continue;
        const base = t.kind === 'view' ? t.parent : t, l = (t.level0 ?? 0) + (src.level ?? 0), write = e.resource.kind === 'storage-texture' && e.resource.access !== 'read-only';
        const one = src.level !== undefined || e.resource.kind === 'storage-texture';
        tex.push({ base, write, filter: e.resource.kind === 'texture' && e.resource.sample_type === 'float' && !!base.F.filterCopy && base.samples === 1, l0: l, l1: one ? l + 1 : (t.level0 ?? 0) + (t.kind === 'view' ? t.levels : base.mips), s0: t.slice0 ?? 0, s1: t.kind === 'view' ? t.slice0 + t.slices : base.gd });
      }
    }
    return { tex, buf };
  }
  // those that have guest memory behind them
  const memoryOf = (v, bind) => { const u = usesOf(v, bind); return [...new Set([...u.buf.map((x) => x.b), ...u.tex.filter((x) => x.base.backing).map((x) => x.base)])]; };
  // an empty slot: zeros of the shape the shader declares (Metal reads zero from an unbound argument)
  const CHUNK = 1 << 18, transientPool = [];
  const dummies = new Map();
  function dummyTexture(R) {
    const storage = R.kind === 'storage-texture', dim = R.view_dimension, key = `${storage ? R.format : R.sample_type} ${dim} ${!!R.multisampled}`;
    if (!dummies.has(key)) {
      const format = storage ? R.format : { depth: 'depth32float', uint: 'rgba8uint', sint: 'rgba8sint' }[R.sample_type] ?? 'rgba8unorm';
      dummies.set(key, device.createTexture({ size: [1, 1, dim.startsWith('cube') ? 6 : 1], format, dimension: dim === '3d' ? '3d' : dim === '1d' ? '1d' : '2d', sampleCount: R.multisampled ? 4 : 1,
        usage: storage ? TU.STORAGE_BINDING : TU.TEXTURE_BINDING | (R.multisampled ? TU.RENDER_ATTACHMENT : 0) }));
    }
    return dummies.get(key).createView({ dimension: dim });
  }
  function dummy(kind, make) { if (!dummies.has(kind)) dummies.set(kind, make()); return dummies.get(kind); }
  const zeroBuffer = () => dummy('buffer', () => device.createBuffer({ size: 65536, usage: GU.STORAGE | GU.UNIFORM }));
  const plainSampler = (type) => dummy(`sampler ${type}`, () => device.createSampler(type === 'comparison' ? { compare: 'always' } : {}));
  // a texture argument's view as the shader declares it, of the texture or of the copy that stands for it (hazards)
  function argumentView(t, R, level, copy) {
    const base = t.kind === 'view' ? t.parent : t, storage = R.kind === 'storage-texture', dim = R.view_dimension;
    if ((dim === '3d') !== (base.type === 7) || (!storage && !!R.multisampled !== base.samples > 1)) return null;
    const layers = t.kind === 'view' ? t.slices : base.gd, levels = t.kind === 'view' ? t.levels : base.mips;
    const aspect = t.F.aspect ?? (/^depth.*stencil/.test(base.format) ? 'depth-only' : undefined);
    const count = dim === '3d' ? undefined : dim === 'cube' ? 6 : dim.endsWith('array') ? layers : 1;
    if (dim.startsWith('cube') && layers < 6) return null;
    return (copy ?? base.gpu).createView({ dimension: dim, ...(t.format !== base.format ? { format: t.format } : {}), baseMipLevel: (t.level0 ?? 0) + (level ?? 0), mipLevelCount: storage || level !== undefined ? 1 : levels,
      ...(count ? { baseArrayLayer: t.slice0 ?? 0, arrayLayerCount: count } : {}), ...(aspect ? { aspect } : {}) });
  }
  // a texture's float copy, for layouts that filter it: WebGPU filters no 16-bit normalized texels. The texture itself stays
  // what it is: a target and a destination in its own format (clamped, blended, its bytes kept)
  const filterPipes = new Map();
  function filterable(enc, t) {
    const deep = t.type === 7, wide = features.has('float32-filterable') ? '32float' : '16float';
    const format = (deep ? 'rgba' : /^(r|rg|rgba)(?=16)/.exec(t.format)[0]) + wide;
    t.filt ??= { tex: device.createTexture({ size: [t.gw, t.gh, t.gd], format, mipLevelCount: t.mips, dimension: deep ? '3d' : '2d', usage: TU.TEXTURE_BINDING | (deep ? TU.STORAGE_BINDING : TU.RENDER_ATTACHMENT) }) };
    let pipe = filterPipes.get(format + deep);
    if (!pipe) {
      const visibility = deep ? 4 : 2, bgl = device.createBindGroupLayout({ entries: [{ binding: 0, visibility, texture: { sampleType: 'unfilterable-float', viewDimension: deep ? '3d' : '2d' } },
        ...(deep ? [{ binding: 1, visibility, storageTexture: { access: 'write-only', format, viewDimension: '3d' } }] : [])] });
      const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl] }), module = device.createShaderModule({ code: deep
        ? `@group(0) @binding(0) var t: texture_3d<f32>; @group(0) @binding(1) var o: texture_storage_3d<${format}, write>;
@compute @workgroup_size(4, 4, 4) fn cs(@builtin(global_invocation_id) p: vec3u) { if (all(p < textureDimensions(t))) { textureStore(o, p, textureLoad(t, p, 0)); } }`
        : `@group(0) @binding(0) var t: texture_2d<f32>;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(f32(i & 1u) * 4 - 1, f32(i >> 1u) * 4 - 1, 0, 1); }
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f { return textureLoad(t, vec2u(p.xy), 0); }` });
      filterPipes.set(format + deep, pipe = { bgl, p: deep ? device.createComputePipeline({ layout, compute: { module, entryPoint: 'cs' } })
        : device.createRenderPipeline({ layout, vertex: { module, entryPoint: 'vs' }, fragment: { module, entryPoint: 'fs', targets: [{ format }] } }) });
    }
    for (let l = 0; l < t.mips; l++) {
      if (deep) {
        const view = (x) => x.createView({ dimension: '3d', baseMipLevel: l, mipLevelCount: 1 }), pass = enc.beginComputePass();
        pass.setPipeline(pipe.p); pass.setBindGroup(0, device.createBindGroup({ layout: pipe.bgl, entries: [{ binding: 0, resource: view(t.gpu) }, { binding: 1, resource: view(t.filt.tex) }] }));
        pass.dispatchWorkgroups(...[t.gw, t.gh, t.gd].map((n) => Math.ceil(Math.max(1, n >> l) / 4))); pass.end();
      } else for (let layer = 0; layer < t.gd; layer++) {
        const view = (x) => x.createView({ dimension: '2d', baseMipLevel: l, mipLevelCount: 1, baseArrayLayer: layer, arrayLayerCount: 1 });
        const pass = enc.beginRenderPass({ colorAttachments: [{ view: view(t.filt.tex), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] });
        pass.setPipeline(pipe.p); pass.setBindGroup(0, device.createBindGroup({ layout: pipe.bgl, entries: [{ binding: 0, resource: view(t.gpu) }] })); pass.draw(3); pass.end();
      }
    }
    t.filt.ver = t.ver; stats.filterCopies++;
  }
  // the mip levels below the first, each a box filter of the one above
  const mipPipes = new Map();
  function mipmaps(enc, t) {
    if (t.mips < 2) return;
    if (!t.F.render || t.depth || t.type === 7 || t.samples > 1 || /int$/.test(t.format)) throw new Drop('format', `mipmaps of ${t.what}`);
    let pipe = mipPipes.get(t.format);
    if (!pipe) {
      const module = device.createShaderModule({ code: `@group(0) @binding(0) var t: texture_2d<f32>;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(f32(i & 1u) * 4 - 1, f32(i >> 1u) * 4 - 1, 0, 1); }
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let m = textureDimensions(t) - 1u; let a = vec2u(p.xy) * 2u;
  return (textureLoad(t, min(a, m), 0) + textureLoad(t, min(a + vec2u(1, 0), m), 0) + textureLoad(t, min(a + vec2u(0, 1), m), 0) + textureLoad(t, min(a + vec2u(1, 1), m), 0)) * 0.25;
}` });
      const bgl = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: 2, texture: { sampleType: 'unfilterable-float' } }] });
      mipPipes.set(t.format, pipe = { bgl, p: device.createRenderPipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [bgl] }), vertex: { module, entryPoint: 'vs' }, fragment: { module, entryPoint: 'fs', targets: [{ format: t.format }] } }) });
    }
    for (let layer = 0; layer < t.gd; layer++) for (let l = 1; l < t.mips; l++) {
      const view = (level) => t.gpu.createView({ dimension: '2d', baseMipLevel: level, mipLevelCount: 1, baseArrayLayer: layer, arrayLayerCount: 1 });
      const pass = enc.beginRenderPass({ colorAttachments: [{ view: view(l), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] });
      pass.setPipeline(pipe.p); pass.setBindGroup(0, device.createBindGroup({ layout: pipe.bgl, entries: [{ binding: 0, resource: view(l - 1) }] })); pass.draw(3); pass.end();
    }
    stats.mipmaps++;
  }

  // one batch: decode, encode on WebGPU, submit, read back, mark done
  // returns a Promise only when the batch reads back from the GPU (mapAsync needs the event loop); else it is
  // complete on return, in the doorbell call itself, so the guest sees done_seq without waiting for a yield
  // a pipeline the host still compiles is waited for aside: the batch, and its process's after it, go on when it is there; other processes' go
  // by (nothing orders the GPU work of two processes but what the guest waits for, which is not done yet)
  function runBatch(st, h, len, arena, seq) { return drive(st, batchSteps(st, h, len, arena, seq)); }
  function drive(st, steps) {
    const go = () => {
      const r = steps.next();
      if (r.done) return r.value;
      if (r.value.park) { aside(st, steps, r.value.park); return null; }
      return r.value.then(go);
    };
    return go();
  }
  const asides = new Set();   // promises of batches aside
  const failed = (e) => { cur = null; log(`[gpu] batch failed: ${e.stack ?? e}`); };
  function aside(st, steps, until) {
    st.aside = true; stats.asides++;
    const later = until.then(() => {
      inflight++;
      return (chain = chain.then(() => {
        st.aside = false;
        if (st.dead) { steps.return(); return null; }
        return drive(st, steps);
      }).catch(failed).then(async () => {   // then what the process sent meanwhile, in order
        while (!st.aside && st.later.length) { try { const r = st.later.shift()(); if (r) await r; } catch (e) { failed(e); } }
      }).finally(() => inflight--));
    });
    asides.add(later); later.finally(() => asides.delete(later));
  }
  function* batchSteps(st, h, len, arena, seq) {
    const t0 = performance.now();
    if (trace) log(`[gpu] batch ${seq}: ${len} bytes at 0x${h.toString(16)}`);
    const O = st.objects;
    if (st.dead || !owned(st, arena, 512)) { if (!st.dead && !st.unowned) { st.unowned = true; log(`[gpu] arena 0x${arena.toString(16)}: the kernel did not say it is an arena (an older kernel): its work is not run`); } return; }
    if (dv().getUint32(arena, true) !== MAGIC || !owned(st, h, len)) return;   // the process closed its arena
    if (captured(st) && captures < 2000 && capturedBytes < 256 << 20) {   // (with the buffers' contents: up to 1 MiB each, 256 MiB in all)
      captures++;
      const work = u8().slice(h, h + len), bufs = [...st.objects].filter(([, o]) => o.kind === 'buffer' && !o.refused && o.size <= 1 << 20 && owned(st, o.h, o.size)).map(([id, o]) => ({ id, size: o.size, data: base64(u8().slice(o.h, o.h + o.size)) }));
      const json = JSON.stringify({ process: st.who, kind: 'capture', seq: Number(seq), batch: base64(work), buffers: bufs, objects: [...st.objects].map(([id, o]) => ({ id, kind: o.kind, what: o.what })) });
      capturedBytes += json.length; cache?.keepDrop?.(`capture-${String(seq).padStart(6, '0')}-${st.who.replace(/[^\w]+/g, '-')}`, json);
    }
    const cmds = u8().slice(h, h + len);   // a copy: the guest may reuse the memory once the batch is done
    const c = new DataView(cmds.buffer);
    let enc = null, pass = null, passKind = null;
    let p = 0, n = 0, clen = 0;   // where the command being run is
    const uploaded = new Set<any>(), seen = new Map<any, any>(), written = new Map<any, any>(), backedWritten = new Set<any>(), post: any[] = [];
    let readbacks = 0;
    let rs = null, cs = null;   // render / compute encoder state
    const E = () => (enc ??= device.createCommandEncoder());
    const endPass = () => { if (pass) { pass.end(); pass = null; passKind = null; } };
    // what was recorded so far goes to the queue: a queue write after it must not run before it
    const flush = () => { if (enc) { endPass(); sendTransient(); queue.submit([enc.finish()]); enc = null; } };
    st.batch++;
    for (const [id, o] of st.retired) if (o.freed < st.batch - RETIRE) { st.retired.delete(id); release(o); }
    const KINDS = { texture: ['texture', 'view'], 'render pipeline': ['render'], 'compute pipeline': ['compute'], 'depth stencil': ['depthStencil'] };
    // an id's object: one freed a few batches ago is still there for work recorded before (counted); one that never
    // was, is long gone, or was refused says so, with what it was
    const find = (id, kind) => {
      let o = O.get(id);
      if (!o && (o = st.retired.get(id))) dropped(st, 'late', `${kind} ${id} (${o.what}) used after its release: still there`);
      if (!o) throw new Drop('lifetime', `no ${kind} ${id}: ${st.gone.get(id) ?? 'never made by this process'}`);
      if (!(KINDS[kind] ?? [kind]).includes(o.kind)) throw new Drop('lifetime', `${id} is a ${o.kind} (${o.what}), not a ${kind}`);
      return o;
    };
    const obj = (id, kind) => {
      const o = find(id, kind);
      if (o.refused) throw new Drop(o.refused.kind, `${kind} ${id} (${o.what}): ${o.refused.reason}`);
      return o;
    };
    const keep = (id, o) => { const old = O.get(id); if (old) { dropped(st, 'lifetime', `id ${id} made again while it names a ${old.kind} (${old.what})`); retire(id, old); } o.made = Number(seq); if (clen < 65536) o.raw = cmds.slice(p, p + clen); O.set(id, o); return o; };
    const retire = (id, o) => { O.delete(id); o.freed = st.batch; st.retired.set(id, o); st.gone.set(id, `a ${o.kind} (${o.what}) released in batch ${seq}`); if (st.gone.size > 4096) st.gone.delete(st.gone.keys().next().value); };
    // a buffer's contents: guest memory is authoritative between batches, whoever wrote it. b.shadow is always what the GPU's buffer
    // holds (zeros at first, as the GPU's own); what a use can read or write, [lo, hi), is compared with memory once in a batch, and
    // what differs goes to the shadow and from there to the GPU. (What is read of memory is read once: a write in between is the next
    // use's difference.) Bytes outside every use's range are never read, nor written by the GPU
    const useBuffer = (b, lo = 0, hi = b.size4) => {
      lo &= ~3; hi = Math.min(align(hi, 4), b.size4);
      const s = seen.get(b);
      if (!s) { if (lo < hi) { seen.set(b, [lo, hi]); refresh(b, lo, hi); } return b; }
      if (lo < s[0]) { refresh(b, lo, s[0]); s[0] = lo; }
      if (hi > s[1]) { refresh(b, s[1], hi); s[1] = hi; }
      return b;
    };
    const refresh = (b, lo, hi) => {
      const end = Math.min(hi, b.size), n = end - lo;
      if (n <= 0) return;
      need(st, b.h + lo, n, b.what);
      b.shadow ??= new Uint8Array(b.size4);
      if (b.suspect) { b.suspect = false; queue.writeBuffer(b.gpu, 0, b.shadow); }   // (a batch that failed: was its write one of what did?)
      stats.compared += n;
      if (wholeUploads) { b.shadow.set(u8().subarray(b.h + lo, b.h + end), lo); queue.writeBuffer(b.gpu, lo, b.shadow, lo, hi - lo); stats.upBytes += n; stats.upBuffer += n; return; }
      changed(b.h + lo, b.shadow, lo, n, 2048, (a, z) => {   // (a call costs what 4 KB do: runs with less than 2 KB between them go together)
        a &= ~3; z = Math.min(align(z, 4), b.size4);
        b.shadow.set(u8().subarray(b.h + a, Math.min(b.h + z, b.h + b.size)), a);
        queue.writeBuffer(b.gpu, a, b.shadow, a, z - a); stats.upBytes += z - a; stats.upBuffer += z - a; stats.upRuns++;
      });
    };
    // the GPU may write [lo, hi) of it
    const wrote = (b, lo, hi) => { const w = written.get(b); lo &= ~3; hi = Math.min(align(hi, 4), b.size4); if (!w) written.set(b, [lo, hi]); else { w[0] = Math.min(w[0], lo); w[1] = Math.max(w[1], hi); } };
    const texOf = (t) => (t.kind === 'view' ? t.parent : t);
    // a cast view and its texture hold the same bits: what was written last is copied to the other before it is used
    const castStale = (b) => (b.castOf ? (!b.castOf.dirty && b.castOf.seen !== b.castOf.base.ver) || castStale(b.castOf.base) : false) || [...(b.casts ?? [])].some((c) => c.castOf.dirty);
    const texelCopy = (from, fl, fs, to, tl, ts, w, hh, bytes2, layers) => {
      const row = align(w * bytes2, 256), sb = device.createBuffer({ size: row * hh * layers, usage: GU.COPY_SRC | GU.COPY_DST }); post.push(() => sb.destroy());
      E().copyTextureToBuffer({ texture: from, mipLevel: fl, origin: [0, 0, fs] }, { buffer: sb, bytesPerRow: row, rowsPerImage: hh }, [w, hh, layers]);
      E().copyBufferToTexture({ buffer: sb, bytesPerRow: row, rowsPerImage: hh }, { texture: to, mipLevel: tl, origin: [0, 0, ts] }, [w, hh, layers]);
      stats.castCopies++;
    };
    const syncCasts = (b) => {   // no pass is open
      const each = (c, f) => { for (let l = 0; l < c.mips; l++) f(l, Math.max(1, c.gw >> l), Math.max(1, c.gh >> l)); };
      for (const c of b.casts ?? []) if (c.castOf.dirty) {
        const k = c.castOf; each(c, (l, w, hh) => texelCopy(c.gpu, l, 0, b.gpu, k.level0 + l, k.slice0, w, hh, b.F.hostBytes, c.gd));
        k.dirty = false; b.drawn = true; b.ver++; k.seen = b.ver; if (b.backing) backedWritten.add(b);
      }
      const k = b.castOf; if (!k) return;
      syncCasts(k.base);
      if (!k.dirty && k.seen !== k.base.ver) { each(b, (l, w, hh) => texelCopy(k.base.gpu, k.level0 + l, k.slice0, b.gpu, l, 0, w, hh, b.F.hostBytes, b.gd)); k.seen = k.base.ver; b.ver++; }
    };
    const useTexture = (t) => {
      const base = texOf(t);
      if (!pass && castStale(base)) { if (base.castOf) useTexture(base.castOf.base); syncCasts(base); }   // (in a pass: hazards)
      if (base.memNewer) syncFromMemory(base);
      if (base.backing && !base.gpuNewer && !uploaded.has(base)) { uploaded.add(base); upload(base, { h: base.backing.h, bpr: base.backing.bpr }); }
      return base;
    };
    const viewOf = (t, extra = {}) => {
      if (t.kind === 'view') {
        return t.parent.gpu.createView({ format: t.format, baseMipLevel: t.level0, mipLevelCount: t.levels,
          baseArrayLayer: t.slice0, arrayLayerCount: t.slices, ...extra });
      }
      return t.gpu.createView(extra);
    };
    const markWritten = (t) => { const b = texOf(t); b.drawn = true; b.ver++; if (b.castOf) b.castOf.dirty = true; if (b.backing) backedWritten.add(b); };
    const destroyLater = [];
    cur = { useBuffer, useTexture, markWritten, wrote, destroyLater, st };
    device.pushErrorScope('validation');
    // (scopes are a stack of the device's: none of this batch's is open while others run)
    const mine = cur;
    const reportErrors = () => {
      const touched = [...seen.keys()];
      device.popErrorScope().then((e) => { if (e) { for (const b of touched) b.suspect = true; for (const t of [...shadows]) dropShadow(t); st.n.droppedBatches++; dropped(st, 'webgpu', e.message, () => ({ seq: Number(seq), work: 'batch', batch: base64(cmds.subarray(0, 1 << 18)) })); tell(st, 'problems', `WebGPU error: ${e.message.split('\n')[0].slice(0, 220)}`); } }, () => {});
    };
    function* wait(p) { reportErrors(); cur = null; yield { park: waitFor(p) }; device.pushErrorScope('validation'); cur = mine; }

    // ---- memory: what the GPU wrote in this batch goes back to guest memory, at the batch's end or earlier, when something
    // that shares the memory is used next (a linear texture and its buffer, two buffers over the same bytes, a blit's
    // destination): then the memory is right, and everything is read from it again
    const maps = [];            // read-backs recorded: run in order once submitted
    const pendingMem = [];      // the guest ranges they fill
    function* sync() {
      stats.syncs++;
      const inPass = pass && passKind === 'render';
      endPass();
      collect();
      flush();
      const run = maps.splice(0);
      yield (async () => { for (const f of run) await f(); })();
      uploaded.clear(); seen.clear(); written.clear(); backedWritten.clear(); pendingMem.length = 0;
      if (inPass) resume();
    }
    const range = (x): [number, number] | null => (x.kind === 'buffer' ? [x.h, x.size4] : x.backing ? [x.backing.h, x.backing.bpr * x.h] : null);
    // does any of these resources share memory with something written on the GPU, other than itself?
    const dirty = () => written.size + backedWritten.size + pendingMem.length > 0;
    const stale = (list) => dirty() && list.some((x) => {
      const a = range(x);
      if (!a) return false;
      for (const w of written.keys()) if (w !== x && w.kind === 'buffer' && overlap(a[0], a[1], ...(range(w) as [number, number]))) return true;
      for (const t of backedWritten) if (t !== x && !(t.scanout && !keepScanout) && overlap(a[0], a[1], ...(range(t) as [number, number]))) return true;
      return pendingMem.some(([h, n]) => overlap(a[0], a[1], h, n));
    });

    // ---- passes: a render pass can be left for copies and entered again
    const regionDraw = (prim, count, inst, ib) => {   // env XNU_GPU_REGION=1: the area drawn into the first target of the pass, by scissor (else the whole target)
      const a0 = rs.at?.[0]; if (!regionLog || !a0?.t.rg) return;
      const g = a0.t.rg, [x, y, w, h] = rs.scissor ?? [0, 0, a0.w, a0.h];
      const x0 = Math.max(0, x), y0 = Math.max(0, y), x1 = Math.min(a0.w, x + w), y1 = Math.min(a0.h, y + h);
      if (regionLog > 1) (g.list ??= []).push(`p${g.passes}:${prim}/${count}x${inst || 1}${ib ? 'i' : ''} vp ${rs.viewport ? rs.viewport.slice(0, 4).map(Math.round).join(',') : '-'} sc ${rs.scissor ? rs.scissor.join(',') : '-'}`);
      if (x1 <= x0 || y1 <= y0) return;
      g.draws++; g.area += (x1 - x0) * (y1 - y0); g.x0 = Math.min(g.x0, x0); g.y0 = Math.min(g.y0, y0); g.x1 = Math.max(g.x1, x1); g.y1 = Math.max(g.y1, y1);
    };
    const resume = () => {
      const d = rs.desc;
      pass = E().beginRenderPass({ colorAttachments: d.colorAttachments.map((c) => c && { ...c, loadOp: 'load' }),
        depthStencilAttachment: d.depthStencilAttachment && { ...d.depthStencilAttachment, ...(d.depthStencilAttachment.depthLoadOp ? { depthLoadOp: 'load' } : {}), ...(d.depthStencilAttachment.stencilLoadOp ? { stencilLoadOp: 'load' } : {}) } });
      passKind = 'render';
      if (rs.viewport) pass.setViewport(...rs.viewport);
      if (rs.scissor) pass.setScissorRect(...rs.scissor);
      if (rs.blend) pass.setBlendConstant(rs.blend);
      if (rs.stencilRef) pass.setStencilReference(rs.stencilRef);
      rs.scope = new Map();
    };
    // copies of the resources a draw or dispatch may not bind as they are (WebGPU: one pass, or one dispatch, uses a texture's
    // part or a buffer either to read or to write): a texture that is also a target, or is written by the same draw
    // through another argument, is sampled from a copy made just before; one that an earlier draw of the pass used the
    // other way ends the pass and goes on in a new one
    const hazards = (v, bind, compute) => {
      const uses = usesOf(v, bind), subst = new Map(), copies: any[] = [], filtered = new Set<any>(), stales = new Set<any>(), casts = new Set<any>(uses.tex.map((u) => u.base).filter(castStale));
      let split = casts.size > 0;
      const same = (a, b) => a.base === b.base && a.l0 < b.l1 && b.l0 < a.l1 && a.s0 < b.s1 && b.s0 < a.s1;
      const targets = compute ? [] : rs.parts;
      for (const u of uses.tex) {
        const t = targets.find((x) => same(x, u)), w = uses.tex.find((x) => x !== u && x.write !== u.write && same(x, u));
        if (u.write) { if (t) throw new Drop('hazard', `${u.base.what} is a target of the pass and written by the shader`); continue; }
        if (u.filter) {   // sampled from its float copy, made again if the texture changed (or is being drawn into)
          useTexture(u.base);
          if (t || w || u.base.filt?.ver !== u.base.ver) stales.add(u.base);
          filtered.add(u.base);
          continue;
        }
        if (t || w) { if (!copies.some((c) => c.base === u.base)) copies.push(u); else { const c = copies.find((x) => x.base === u.base); c.l0 = Math.min(c.l0, u.l0); c.l1 = Math.max(c.l1, u.l1); } }
      }
      const bufCopies = new Set<any>();
      for (const b of uses.buf) if (!b.write && uses.buf.some((x) => x.write && x.b === b.b)) bufCopies.add(b.b);
      if (!compute) {
        for (const u of uses.tex) if (!u.filter && !copies.some((c) => c.base === u.base)) for (const x of rs.scope.get(u.base) ?? []) if (x.write !== u.write && same(x, u)) split = true;
        for (const b of uses.buf) if (!bufCopies.has(b.b)) for (const x of rs.scope.get(b.b) ?? []) if (x.write !== b.write) split = true;
        for (const c of copies) if (!c.write && (rs.scope.get(c.base) ?? []).some((x) => x.write && same(x, c))) split = true;
      }
      if (copies.length || bufCopies.size || split || stales.size) {
        stats.hazardSplits++;
        pass.end(); pass = null;
        for (const t of casts) useTexture(t);
        for (const t of stales) { filterable(E(), t); if (targets.some((x) => x.base === t) || uses.tex.some((x) => x.write && x.base === t)) t.filt.ver = -1; }   // written on after this: not for later use
        for (const u of copies) subst.set(u.base, copyOf(u));
        for (const b of bufCopies) {
          const c = device.createBuffer({ size: b.size4, usage: GU.STORAGE | GU.COPY_DST });
          E().copyBufferToBuffer(useBuffer(b).gpu, 0, c, 0, b.size4); post.push(() => c.destroy()); subst.set(b, c);
        }
        if (compute) { pass = E().beginComputePass(); passKind = 'compute'; } else resume();
      }
      for (const t of filtered) subst.set(t, t.filt.tex);
      if (!compute) {
        for (const u of uses.tex) if (u.write || !subst.has(u.base)) { if (!rs.scope.has(u.base)) rs.scope.set(u.base, []); rs.scope.get(u.base).push(u); }
        for (const b of uses.buf) if (!subst.has(b.b) || b.write) { if (!rs.scope.has(b.b)) rs.scope.set(b.b, []); rs.scope.get(b.b).push(b); }
      }
      return subst.size ? subst : null;
    };
    // the levels a view reads of a texture, as another texture of the same shape
    const copyOf = (u) => {
      const t = u.base, key = `${t.format} ${t.gw} ${t.gh} ${t.gd} ${t.mips} ${t.samples} ${t.type === 7}`;
      const free = copyPool.get(key) ?? []; copyPool.set(key, free);
      const c = device.createTexture({ size: [t.gw, t.gh, t.gd], format: t.format, mipLevelCount: t.mips, sampleCount: t.samples, dimension: t.type === 7 ? '3d' : '2d', viewFormats: t.viewFormats,
        usage: TU.TEXTURE_BINDING | TU.COPY_DST | (t.samples > 1 ? TU.RENDER_ATTACHMENT : 0) });
      post.push(() => c.destroy());
      for (let l = u.l0; l < u.l1; l++) {
        const d = t.type === 7 ? Math.max(1, t.gd >> l) : t.gd;
        E().copyTextureToTexture({ texture: t.gpu, mipLevel: l }, { texture: c, mipLevel: l }, [Math.max(1, t.gw >> l), Math.max(1, t.gh >> l), d]);
      }
      return c;
    };
    // a blit stays in its buffer
    const inBuffer = (b, off, n) => { if (!(off >= 0 && n >= 0 && off + n <= b.size)) { stats.memoryRefused++; throw new Drop('memory', `${b.what}: ${n} bytes at ${off} end after it`); } };
    const spanOf = (t, w, hh, d, bpr, bpi) => { const F = t.F, rows = Math.ceil(hh / F.block[1]); return (bpi || bpr * rows) * (Math.max(1, d) - 1) + bpr * (rows - 1) + Math.ceil(w / F.block[0]) * F.bytes; };
    // the bound arguments with those argument buffers hold: each handle the pipeline's stages use, read from the guest's memory as
    // it is at this point (what the GPU wrote there first goes back to it), in the slot the translation gave its path
    const bufferAt = (a) => {
      if (!a) return null;
      let in_ = null;
      for (const o of O.values()) if (o.kind === 'buffer' && a >= o.h && a < o.h + o.size) { if (a === o.h) return { buf: o, off: 0 }; if (!in_ || o.size < in_.buf.size) in_ = { buf: o, off: a - o.h }; }
      return in_;
    };
    function* withArguments(P, bind) {
      const all = argumentPaths(P);
      if (!all.length) return bind;
      const out = bind.map((B) => ({ buffers: new Map(B.buffers), textures: new Map(B.textures), samplers: new Map(B.samplers) }));
      for (const { stage, paths } of all) for (const path of paths) {
        const B = out[stage], what = `${P.what}: ${STAGES[stage]} argument buffer ${path.buffer}, ${path.type} at ${path.offsets.join('>')}`;
        let at = bind[stage].buffers.get(path.buffer);
        const words = function* (b, off, n) {   // n words of 64 bits, those that are there
          const have = Math.max(0, Math.min(n, Math.floor((b.buf.size - off) / 8)));
          if (b.buf.kind === 'bytes') return new DataView(b.buf.data.buffer, b.buf.data.byteOffset + off, have * 8);
          if (dirty() && (written.has(b.buf) || stale([b.buf]))) yield* sync();
          const r = bytes(st, b.buf.h + off, have * 8, b.buf.what);
          return new DataView(r.buffer, r.byteOffset, have * 8);
        };
        for (const off of path.offsets.slice(0, -1)) {
          if (!at) break;
          const d = yield* words(at, at.off + off, 1);
          at = d.byteLength ? bufferAt(Number(d.getBigUint64(0, true))) : null;
        }
        if (!at) continue;   // nothing bound: zeros, as an empty slot
        const off = at.off + path.offsets.at(-1), dims = path.array, inner = dims.length > 1 ? dims.at(-1)[1] : 1;   // (elements of the second index's array)
        // element k: its number runs fastest in the last index
        const where = (k) => (dims.length > 1 ? Math.floor(k / inner) * dims[0][0] + (k % inner) * dims[1][0] : dims.length ? k * dims[0][0] : 0);
        let n = 1;
        if (dims.length) { const outer = dims[0][1] || Math.max(1, Math.ceil((at.buf.size - off) / dims[0][0])); n = Math.min(SLOTS + 1, outer * inner); }
        const d = yield* words(at, off, Math.floor(where(n - 1) / 8) + 1);
        for (let k = 0; k < n && where(k) + 8 <= d.byteLength; k++) {
          const w = Number(d.getBigUint64(where(k), true));
          if (!w) continue;
          let o;
          if (path.kind === 'buffer') o = bufferAt(w);
          else { o = O.get(w) ?? st.retired.get(w); if (o && (o.refused || !(path.kind === 'texture' ? ['texture', 'view'] : ['sampler']).includes(o.kind))) o = null; }
          if (!o) { if (n === 1) dropped(st, 'binding', `${what}: 0x${w.toString(16)} names no ${path.kind}, zeros instead`); continue; }
          if (k >= SLOTS) throw new Drop('binding', `${what}: more than ${SLOTS} elements`);
          (path.kind === 'buffer' ? B.buffers : path.kind === 'texture' ? B.textures : B.samplers).set(path.slot + k, o);
        }
      }
      return out;
    }
    // bytes of a batch's own (setBytes, the executor's uniforms): pieces of buffers shared by many, written in one go before the work that
    // reads them is submitted
    const chunks = [];   // this batch's, of the host's pool
    const transient = (x) => {
      if (x.in === st.batch && x.owner === cur) return x;
      const n = align(x.size4, 256);
      let c = chunks.at(-1);
      if (!c || c.used + n > c.size) { const size = Math.max(CHUNK, n); c = size === CHUNK && transientPool.pop() || { size, data: new Uint8Array(size), gpu: device.createBuffer({ size, usage: GU.STORAGE | GU.UNIFORM | GU.COPY_DST }) }; c.used = c.sent = 0; chunks.push(c); }
      c.data.fill(0, c.used, c.used + n); c.data.set(x.data, c.used);
      x.gpu = c.gpu; x.at = c.used; x.in = st.batch; x.owner = cur; c.used += n; stats.upTransient += n;
      return x;
    };
    const sendTransient = () => { for (const c of chunks) if (c.sent < c.used) { queue.writeBuffer(c.gpu, c.sent, c.data, c.sent, c.used - c.sent); stats.upBytes += c.used - c.sent; c.sent = c.used; } };
    // those a shader may write have a buffer of their own
    const ownBytes = (x) => { if (!x.own) { x.own = device.createBuffer({ size: x.size4, usage: GU.STORAGE | GU.COPY_DST | GU.COPY_SRC }); const pad = new Uint8Array(x.size4); pad.set(x.data); queue.writeBuffer(x.own, 0, pad); post.push(() => x.own.destroy()); } x.gpu = x.own; return x; };
    cur.ownBytes = ownBytes; cur.transient = transient;
    const copyPool = new Map();
    // the GPU-written things' read-backs, recorded
    const collect = () => {
      for (const [b, [lo, hi]] of written) {
        if (b.kind !== 'buffer' || hi <= lo) continue;
        const batchNo = st.batch, n = hi - lo, sb = device.createBuffer({ size: n, usage: GU.COPY_DST | GU.MAP_READ });
        E().copyBufferToBuffer(b.gpu, lo, sb, 0, n);
        readbacks++; maps.push(async () => { await sb.mapAsync(MM.READ);
          // only the words the GPU changed: the CPU may have written others since. The shadow is then the GPU's again
          const now = new Uint8Array(sb.getMappedRange()), was = (b.shadow ??= new Uint8Array(b.size4)), parts = [], end = Math.min(hi, b.size) - lo;
          if (b.freed !== undefined && b.freed < batchNo) { stats.memoryRefused++; dropped(st, 'memory', `${b.what} released before the batch that writes it: not written`); }
          else {
            const w = new Uint32Array(now.buffer, now.byteOffset, n >> 2), o = new Uint32Array(was.buffer, lo, n >> 2);
            for (let k = 0; k < w.length;) {
              if (w[k] === o[k]) { k++; continue; }
              const a = k; while (k < w.length && w[k] !== o[k]) k++;
              if (a * 4 < end) parts.push([b.h + lo + a * 4, now.subarray(a * 4, Math.min(k * 4, end))]);
            }
            writeParts(st, parts, b.what);
          }
          was.set(now, lo);
          stats.downBytes += n; sb.unmap(); sb.destroy(); });
      }
      for (const t of backedWritten) {
        if (t.scanout && !keepScanout) { t.gpuNewer = true; continue; }   // the display shows it from the GPU
        download(t, { x: 0, y: 0, z: 0, w: t.w, h: t.h, d: 1, level: 0, slice: 0, to: t.backing.h, bpr: t.backing.bpr, bpi: 0 }, () => onFrame?.(t));
      }
    };
    // a texture's part into guest memory, once the batch's work so far is done
    const download = (t, { x, y, z, w, h: hh, d, level, slice, to, bpr, bpi }, then = null, held = null) => {
      const F = t.F, [bw, bh] = F.block;
      if (t.depth && !/^(depth16unorm|stencil8)$/.test(t.format)) throw new Drop('format', `${t.what}: WebGPU cannot read ${t.format} back`);
      endPass();
      const cols = Math.ceil(w / bw), rows = Math.ceil(hh / bh), row = align(cols * F.hostBytes, 256);
      const sb = device.createBuffer({ size: row * rows * d, usage: GU.COPY_DST | GU.MAP_READ });
      E().copyTextureToBuffer({ texture: t.gpu, mipLevel: level, origin: [x, y, t.type === 7 ? z : slice] }, { buffer: sb, bytesPerRow: row, rowsPerImage: rows }, [align(w, bw), align(hh, bh), d]);
      const image = bpi || bpr * rows, span = image * (d - 1) + bpr * (rows - 1) + cols * F.bytes;
      need(st, to, span, `${t.what} into memory`);
      pendingMem.push([to, span]);
      readbacks++; maps.push(async () => {
        await sb.mapAsync(MM.READ);
        const src = new Uint8Array(sb.getMappedRange()), parts = [];
        for (let k = 0; k < d; k++) for (let y2 = 0; y2 < rows; y2++) {
          let line = src.subarray((k * rows + y2) * row, (k * rows + y2) * row + cols * F.hostBytes);
          if (F.down) line = F.down(line.slice());
          if (held) changedRuns(t, held, y2, line, to + y2 * bpr, F.bytes, parts); else parts.push([to + k * image + y2 * bpr, line]);
        }
        writeParts(st, parts, `${t.what} into memory`);
        stats.downBytes += cols * F.bytes * rows * d;
        if (held) { if (held.newer) { held.newer = false; if (t.mirror?.h === to) t.memNewer = true; } stats.partialWriteBacks++; }
        if (captured(st)) captureCopy(st, `read ${held ? 'of what changed ' : ''}from`, t, to, w, hh, bpr);
        sb.unmap(); sb.destroy(); then?.();
      });
    };
    // a surface's texture goes back whole after each command buffer (XnuCpuMetal), though the work wrote a part: another texture of the surface, or
    // the CPU, may have written the rest since this one took its copy (VideoToolbox makes an image of 512x512 tiles, each written by itself).
    // Only what differs from the copy taken goes back; what else has changed in memory is newer than the texture
    const changedRuns = (t, held, y, line, at, texel, parts) => {
      const was = held.data.subarray(y * held.bpr, y * held.bpr + line.length), mem = u8().subarray(at, at + line.length), n = line.length;
      for (let i = 0; i < n;) {
        let same = true; for (let k = 0; k < texel; k++) if (line[i + k] !== was[i + k]) { same = false; break; }
        if (same) { if (!held.newer) for (let k = 0; k < texel; k++) if (mem[i + k] !== was[i + k]) { held.newer = true; break; } i += texel; continue; }
        const from = i;
        for (; i < n; i += texel) { let eq = true; for (let k = 0; k < texel; k++) if (line[i + k] !== was[i + k]) { eq = false; break; } if (eq) break; }
        parts.push([at + from, line.subarray(from, i)]);
      }
      was.set(line);
    };
    // guest bytes into a texture's part
    const upload = (t, { x = 0, y = 0, z = 0, w = t.w, hh = t.h, d = 1, level = 0, slice = 0, h: from, bpr, bpi = 0 }) => {
      const F = t.F, [bw, bh] = F.block, rows = Math.ceil(hh / bh);
      if (t.depth && !/^(depth16unorm|stencil8)$/.test(t.format)) throw new Drop('format', `${t.what}: WebGPU cannot write ${t.format} from memory`);
      const cols = Math.ceil(w / bw), image = bpi || bpr * rows, n = image * (d - 1) + bpr * (rows - 1) + cols * F.bytes;
      if (d === 1 && !level && !slice && !z && shadowed(st, t, x, y, w, hh, from, bpr)) return;
      t.ver++;
      let data = bytes(st, from, n, `${t.what} from memory`); stats.upTexture += n;
      if (F.up) { const pad = new Uint8Array(align(n, 4)); pad.set(data); data = F.up(pad); }
      queue.writeTexture({ texture: t.gpu, mipLevel: level, origin: [x, y, t.type === 7 ? z : slice] }, data,
        { bytesPerRow: bpr, rowsPerImage: bpi ? Math.floor(bpi / bpr) : rows }, [align(w, bw), align(hh, bh), d]);
    };

    // a draw whose fragment function reads the target (framebuffer fetch; WebGPU has none): one primitive at a time,
    // each in its own pass after a copy of the target, the copy bound as the function's [[color(n)]] (AirWgsl's
    // PassPlan::PerPrimitive)
    const snaps = new Map();   // attachment's shape -> its snapshot texture, for this batch
    const drawFetching = (v, odd, bind, prim, vstart, count, inst, binst, ib, itype, ioff, bvertex) => {
      const per = [1, 2, 2, 3, 3][prim], strip = prim === 2 || prim === 4;
      const prims = strip ? Math.max(0, count - per + 1) : Math.floor(count / per);
      if (prims * inst > 65536) throw new Drop('pipeline', `framebuffer fetch in ${prims * inst} primitives`);
      if (ib) useBuffer(ib, ioff, ioff + count * (itype === 0 ? 2 : 4));
      for (let i = 0; i < inst; i++) for (let k = 0; k < prims; k++) {
        pass.end(); pass = null;
        const bound = new Map();
        for (const a of v.fetched) {
          const x = rs.at[a];
          if (!x) throw new Drop('binding', `framebuffer fetch of attachment ${a}, which the pass lacks`);
          const format = x.t.format, base = texOf(x.t), samples = base.samples, key = `${format} ${x.w} ${x.h} ${samples}`;
          let s = snaps.get(key + a);
          if (!s) {
            s = device.createTexture({ size: [x.w, x.h], format, sampleCount: samples, usage: TU.TEXTURE_BINDING | TU.COPY_DST | (samples > 1 ? TU.RENDER_ATTACHMENT : 0) });
            snaps.set(key + a, s); post.push(() => s.destroy());
          }
          const [sx, sy, sw, sh] = samples > 1 || !rs.scissor ? [0, 0, x.w, x.h] : rs.scissor;   // the primitive reaches no further
          E().copyTextureToTexture({ texture: base.gpu, mipLevel: x.level, origin: [sx, sy, x.slice] }, { texture: s, origin: [sx, sy] }, [sw, sh, 1]);
          bound.set(a, s);
        }
        resume();
        const vv = k & 1 ? odd : v, first = k * (strip ? 1 : per);
        const sub = hazards(vv, bind, false);
        pass.setPipeline(pipelineOf(vv));
        bindGroups(pass, vv, bind, { base_vertex: bvertex || vstart, base_instance: binst }, bound, sub);
        if (ib) { pass.setIndexBuffer(ib.gpu, itype === 0 ? 'uint16' : 'uint32', ioff); pass.drawIndexed(per, 1, first, bvertex, binst + i); }
        else pass.draw(per, 1, vstart + first, binst + i);
        stats.fetchPrims = (stats.fetchPrims ?? 0) + 1;
      }
    };

    while (p + 8 <= len) {
      const op = c.getUint32(p, true); clen = c.getUint32(p + 4, true);
      if (clen < 8 || p + clen > len) { fail(st, arena, `bad command at ${p} (op ${op}, len ${clen})`); break; }
      let q = p + 8;
      const g = () => { const v = c.getBigUint64(q, true); q += 8; return v; };
      const gi = () => Number(g());
      const gd = () => { const v = c.getFloat64(q, true); q += 8; return v; };
      const gf = () => { const v = c.getFloat32(q, true); q += 8; return v; };
      const linkedFunctions = () => { const l = []; if (q < p + clen) for (let k = gi(); k > 0; k--) { const stage = gi(), fid = gi(); if (fid) l.push({ stage, fn: obj(fid, 'function') }); } return l; };   // MTLLinkedFunctions
      const gs = () => { const n = gi(); const b = cmds.slice(q, q + n); q += align(n, 8); return b; };
      n++;
      if (trace) log(`[gpu] batch ${seq} op ${op} len ${clen}`);
      try {
        if (rs?.dead && op > OP.RENDER_BEGIN && op < OP.COMPUTE_BEGIN && op !== OP.RENDER_END) {   // said once, at its begin
          if (op === OP.DRAW || op === OP.DRAW_INDEXED) { st.n.droppedDraws++; dropped(st, 'pass', rs.dead); }
          p += clen; continue;
        }
        switch (op) {
        case OP.BUFFER_NEW: {
          const id = gi(), size = gi(), bh = gi();
          const size4 = Math.max(4, align(size, 4)), what = `buffer ${size} bytes`;
          if (!owned(st, bh, size)) { stats.memoryRefused++; keep(id, { kind: 'buffer', what, refused: { kind: 'memory', reason: `0x${bh.toString(16)} is not in the arena or a live surface` } }); throw new Drop('memory', `buffer ${id} (${what}) at 0x${bh.toString(16)}: not in the arena or a live surface`); }
          const gb = device.createBuffer({ size: size4, usage: GU.STORAGE | GU.UNIFORM | GU.VERTEX | GU.INDEX | GU.COPY_SRC | GU.COPY_DST | GU.INDIRECT });
          keep(id, { kind: 'buffer', what, size, size4, h: bh, gpu: gb });
          break;
        }
        case OP.OBJECT_FREE: {
          const id = gi(), o = O.get(id);
          if (o) retire(id, o); else throw new Drop('lifetime', `release of ${id}: ${st.gone.get(id) ?? 'never made by this process'}`);
          break;
        }
        case OP.TEXTURE_NEW: {
          const id = gi(), type = gi(), fmt = gi(), w = gi(), hh = gi(), d = gi(), mips = gi(), samples = gi(), layers = gi(),
            usage = gi(), bh = gi(), bpr = gi();
          const F = formatOf(fmt), what = `${w}x${hh}${type === 7 ? `x${d}` : ''} ${F.name}${samples > 1 ? ` ${samples}x` : ''}`;
          const no = (kind, reason) => { keep(id, { kind: 'texture', what, type, mtlFormat: fmt, w, h: hh, refused: { kind, reason } }); throw new Drop(kind, `texture ${id} (${what}): ${reason}`); };
          if (F.reason) no('format', F.reason);
          if (samples > 1 && (type !== 4 || samples !== 4 || layers > 1 || mips > 1)) no('format', `${samples} samples${layers > 1 ? ', an array' : ''}: WebGPU has 2D textures of 4 alone`);
          if (usage & 4 && !F.render) no('format', `not a render target on this host (${F.webgpu})`);
          let tu = TU.TEXTURE_BINDING | TU.COPY_SRC | TU.COPY_DST;
          if (F.render && type > 1) tu |= TU.RENDER_ATTACHMENT;             // targets, and how mipmaps are made
          if (usage & 2 && F.store && samples === 1) tu |= TU.STORAGE_BINDING;   // MTLTextureUsageShaderWrite
          const cube = type === 5 || type === 6, gd = type === 7 ? d : cube ? layers * 6 : layers;
          const max = device.limits.maxTextureDimension2D;
          if (w > max || hh > max || gd > (type === 7 ? device.limits.maxTextureDimension3D : device.limits.maxTextureArrayLayers)) no('format', `larger than this host's ${max}`);
          if (bh && !owned(st, bh, bpr * (Math.ceil(hh / F.block[1]) - 1) + Math.ceil(w / F.block[0]) * F.bytes)) { stats.memoryRefused++; no('memory', `its memory 0x${bh.toString(16)} is not in the arena or a live surface`); }
          const viewFormats = sibling(F.webgpu) ? [sibling(F.webgpu)] : [];
          const o = keep(id, { kind: 'texture', what, type, mtlFormat: fmt, F, format: F.webgpu, bpp: F.hostBytes, depth: F.depth, w, h: hh, d, gw: w, gh: hh, gd, mips, samples, layers, usage, refs: 1, ver: 0, viewFormats, storage: !!(usage & 2),
            backing: bh ? { h: bh, bpr } : null });
          device.pushErrorScope('validation');
          o.gpu = device.createTexture({ size: [align(w, F.block[0]), align(hh, F.block[1]), gd], format: F.webgpu, mipLevelCount: mips, sampleCount: samples, dimension: type === 7 ? '3d' : '2d', usage: tu, viewFormats });
          const checked = device.popErrorScope().then((e) => { if (e) { o.refused = { kind: 'webgpu', reason: e.message.split('\n')[0] }; tell(st, 'problems', `texture ${id} (${what}): ${o.refused.reason.slice(0, 200)}`); dropped(st, 'webgpu', o.refused.reason); } }, () => {});
          if (samples > 1) yield checked;   // a format WebGPU does not multisample: known before something uses it (an invalid texture takes its whole command buffer with it)
          break;
        }
        case OP.TEXTURE_VIEW: {
          const id = gi(), parent = find(gi(), 'texture'), fmt = gi(), type = gi(), level0 = gi(), levels = gi(), slice0 = gi(), slices = gi();
          const base = texOf(parent), F = formatOf(fmt), what = `view of ${parent.what}`, v: Record<string, any> = { kind: 'view', what, parent: base, mtlFormat: fmt, F, format: F.webgpu, depth: F.depth, type,
            level0: level0 + (parent.level0 ?? 0), levels, slice0: slice0 + (parent.slice0 ?? 0), slices, w: Math.max(1, base.w >> level0), h: Math.max(1, base.h >> level0) };
          // another format of the same texel size (Metal: any; WebGPU: only the sRGB twin): a texture of its own, kept the same bits
          // as the one it views (syncCasts)
          const cast = !parent.refused && !F.reason && F.webgpu !== base.format && !base.viewFormats.includes(F.webgpu) && F.hostBytes === base.F.hostBytes && !F.up && !base.F.up && !F.depth && !base.depth && F.block[0] === 1 && base.F.block[0] === 1 && base.samples === 1 && base.type !== 7;
          if (cast) {
            const l0 = v.level0, s0 = v.slice0, w = Math.max(1, base.gw >> l0), hh = Math.max(1, base.gh >> l0);
            let tu = TU.TEXTURE_BINDING | TU.COPY_SRC | TU.COPY_DST; if (F.render) tu |= TU.RENDER_ATTACHMENT; if (base.storage && F.store) tu |= TU.STORAGE_BINDING;
            const o = keep(id, { kind: 'texture', what, type, mtlFormat: fmt, F, format: F.webgpu, bpp: F.hostBytes, depth: false, w, h: hh, d: 1, gw: w, gh: hh, gd: slices, mips: levels, samples: 1, layers: slices, refs: 1, ver: 0, viewFormats: [], backing: null,
              castOf: { base, level0: l0, slice0: s0, seen: -1, dirty: false } });
            o.gpu = device.createTexture({ size: [w, hh, slices], format: F.webgpu, mipLevelCount: levels, usage: tu });
            base.refs++; (base.casts ??= new Set()).add(o);
            break;
          }
          if (parent.refused) v.refused = parent.refused;
          else if (F.reason) v.refused = { kind: 'format', reason: F.reason };
          else if (F.webgpu !== base.format && !base.viewFormats.includes(F.webgpu)) v.refused = { kind: 'format', reason: `a view as ${F.name}: WebGPU allows only the sRGB twin of ${base.format}` };
          keep(id, v);
          if (!v.refused) base.refs++;
          else if (!parent.refused) throw new Drop(v.refused.kind, `texture ${id} (${what}): ${v.refused.reason}`);
          break;
        }
        case OP.TEXTURE_WRITE: {
          const t = obj(gi(), 'texture'), base = useTexture(t), x = gi(), y = gi(), z = gi(), w = gi(), hh = gi(), d = gi(), level = gi(),
            slice = gi(), bpr = gi(), bpi = gi(), src = gi();
          flush();
          // a copy of a surface taken by a texture the GPU may write: kept, to tell later what it wrote
          if (t === base) base.held = !x && !y && !z && !level && !slice && w === base.w && hh === base.h && d === 1 && base.usage & 6 && base.F.block[0] === 1 && inSurface(src)
            ? { h: src, bpr, data: bytes(st, src, bpr * (hh - 1) + w * base.F.bytes, base.what), newer: false } : null;
          if (captured(st)) captureCopy(st, `write at ${x},${y} into`, base, src, w, hh, bpr);
          const before = base.ver;
          upload(base, { x, y, z, w, hh, d, level: level + (t.level0 ?? 0), slice: slice + (t.slice0 ?? 0), h: src, bpr, bpi });
          if (base.ver !== before || base.backing) { const own = base.sh?.ver === base.ver; markWritten(t); if (own) base.sh.ver = base.ver; } else base.drawn = true;
          break;
        }
        case OP.TEXTURE_READ: {
          const tv = obj(gi(), 'texture'), t = useTexture(tv), x = gi(), y = gi(), z = gi(), w = gi(), hh = gi(), d = gi(), level = gi() + (tv.level0 ?? 0),
            slice = gi() + (tv.slice0 ?? 0), bpr = gi(), bpi = gi(), dst = gi();
          // the whole texture into guest memory: XnuCpuMetal keeps an IOSurface texture this way (a GPU texture,
          // read back into the surface after each command buffer); that memory is the texture's mirror, which the
          // display finds it by (present), and once it is on the display the copy is skipped
          need(st, dst, bpr * (Math.ceil(hh / t.F.block[1]) - 1) + Math.ceil(w / t.F.block[0]) * t.F.bytes, `${t.what} into memory`);
          if (!x && !y && !z && !level && !slice && w === t.w && hh === t.h && d === 1) {
            t.mirror = { h: dst, bpr, seq: ++mirrorSeq }; t.readSinceLock = true;
            if (t.scanout && !keepScanout) {
              // memory goes stale from here: keep what it holds, so CPU writes can be told apart later (surfaceCpu)
              if (!t.gpuNewer) { t.shadow = bytes(st, dst, bpr * t.h, t.what); t.gpuNewer = true; }
              stats.scanoutSkips++;
              break;
            }
          }
          download(t, { x, y, z, w, h: hh, d, level, slice, to: dst, bpr, bpi }, null, t.held && t.mirror?.h === dst && t.held.h === dst && t.held.bpr === bpr && w === t.w && hh === t.h ? t.held : null);
          break;
        }
        case OP.SAMPLER_NEW: {
          const id = gi(), min = gi(), mag = gi(), mip = gi(), s = gi(), t = gi(), r = gi(), aniso = gi(), cmp = gi(),
            lodMin = gf(), lodMax = gf(), normalized = gi();
          if (aniso > 1 && mip === 1) { const m = 'a sampler of anisotropy with the nearest mipmap level: isotropic here (docs/shader-translation.md)'; st.notes.set(m, (st.notes.get(m) ?? 0) + 1); }
          keep(id, { kind: 'sampler', what: 'sampler', state: { min, mag, mip, address: [s, t, r], aniso, compare: cmp, lodMin, lodMax },
            slot: { min, mag, mip, address: [s, t, r], normalized: !!normalized, compare: cmp, anisotropy: aniso || 1, lod_min: lodMin,
              lod_max: lodMax } });
          break;
        }
        case OP.NOTE: {   // the process an arena belongs to, or a message of its for the log
          const kind = gi(), text = dec.decode(gs());
          if (kind === 0) {
            if (st.hello) {   // a new process in a dead one's arena: none of its objects
              ended.push({ who: st.who, n: st.n, problems: st.problems, notes: st.notes, drops: st.drops });
              for (const o of [...O.values(), ...st.retired.values()]) if (o.kind === 'texture' || o.kind === 'buffer') { o.gpu?.destroy(); dropShadow(o); o.filt?.tex.destroy(); }
              O.clear(); st.pieces?.clear(); Object.assign(st, { ...newArena(arena), later: st.later, objects: O });
            }
            st.hello = true; st.who = text; log(`[gpu] process ${text}: the host GPU`);
          } else tell(st, 'notes', text);
          break;
        }
        case OP.LIBRARY_DATA: {   // a piece of a big metallib (LIBRARY_NEW with src 0 takes them)
          const id = gi(), off = gi(), total = gi(), src = gi(), n = gi();
          st.pieces ??= new Map();
          let b = st.pieces.get(id);
          if (!b || b.length !== total) { b = new Uint8Array(total); st.pieces.set(id, b); }
          if (off + n > b.length) throw new Drop('memory', `library ${id}: a piece past its end`);
          b.set(bytes(st, src, n, 'a library'), off); stats.upLibrary += n;
          break;
        }
        case OP.LIBRARY_NEW: {
          const id = gi(), src = gi(), n = gi(), reply = gi(), cap = gi();
          const data = src ? bytes(st, src, n, 'a library') : st.pieces?.get(id); if (src) stats.upLibrary += n;
          st.pieces?.delete(id);
          if (!data) throw new Error(`library ${id}: no data`);
          need(st, reply, cap, 'a library\'s reply');
          if (!aw) throw new Error('no shader translator on this host (gpu/metal2webgpu/airwgsl-js)');
          // every process that draws loads QuartzCore's 160 MB: equal libraries once
          const lk = libKey(data);
          let L = libraries.get(lk);
          if (!L) { L = { r: awCall('m2w_metallib', data), bytes: data }; libraries.set(lk, L); } else stats.librariesShared++;
          const r = L.r;
          if (!r.ok) {
            const answer = new Uint8Array(cap), out = new DataView(answer.buffer);
            tell(st, 'problems', `metallib (${n} bytes) refused: ${String(r.error).slice(0, 300)}`);
            dropped(st, 'shader', `metallib (${n} bytes): ${r.error}`);
            keep(id, { kind: 'library', what: `library ${n} bytes`, refused: { kind: 'shader', reason: String(r.error).slice(0, 200) } });
            out.setUint32(0, 1, true);
            const e = enc.encode(String(r.error).slice(0, 1024)).subarray(0, cap - 16); answer.set(e, 8);
            write(st, reply, answer.subarray(0, 9 + e.length), 'a library\'s reply');
          } else {
            L.fns ??= new Map(r.functions.map((f) => [f.name, f]));
            if (env.XNU_GPU_LIBLOG) { const ty = {}; for (const f of r.functions) ty[f.type] = (ty[f.type] ?? 0) + 1; log(`[gpu] ${st.who}: library ${id} ${n} bytes, file_type ${data[10]}, ${r.functions.length} functions ${JSON.stringify(ty)}: ${r.functions.slice(0, 6).map((f) => f.name).join(' ')}`); }
            keep(id, { kind: 'library', what: `library ${n} bytes`, bytes: L.bytes, fns: L.fns });
            // Cache the serialized function-list reply for shared libraries (e.g. QuartzCore's 160 MB metallib).
            let cached = L.reply;
            if (!cached || (!L.replyComplete && cached.cap < cap) || cached.bytes.length > cap) {
              const answer = new Uint8Array(cap), out = new DataView(answer.buffer);
              out.setUint32(0, 0, true); out.setUint32(4, r.functions.length, true);
              let at = 8, complete = true;
              for (const f of r.functions) {
                const nm = enc.encode(f.name);
                if (at + 8 + align(nm.length, 4) > cap) { complete = false; break; }
                out.setUint32(at, f.type, true); out.setUint32(at + 4, nm.length, true); answer.set(nm, at + 8);
                at += 8 + align(nm.length, 4);
              }
              cached = { bytes: answer.slice(0, at), cap };
              if (complete || !L.reply || cap > L.reply.cap) { L.reply = cached; L.replyComplete = complete; }
            }
            write(st, reply, cached.bytes, 'a library\'s reply');
          }
          break;
        }
        case OP.FUNCTION_NEW: {
          const id = gi(), lib = obj(gi(), 'library'), name = dec.decode(gs());
          const f = lib.fns.get(name);
          if (!f) { keep(id, { kind: 'function', what: name, refused: { kind: 'shader', reason: 'not in its library' } }); throw new Drop('shader', `no function ${name} in ${lib.what}`); }
          // function constants (MTLFunctionConstantValues) for AirWgsl's entry point
          const constants = [];
          if (q < p + clen) {
            const nc = gi();
            for (let i = 0; i < nc; i++) {
              const index = gi(), data_type = gi(), cname = dec.decode(gs()), value = [...gs()];
              constants.push({ index, data_type, value, ...(cname ? { name: cname } : {}) });
            }
          }
          const link = (q < p + clen && dec.decode(gs())) || name;   // what a pipeline it is linked into calls it
          if (env.XNU_GPU_LIBLOG) log(`[gpu] ${st.who}: function ${name} type ${f.type} of ${lib.what}`);
          keep(id, { kind: 'function', what: name, lib, name, link, f, constants });
          break;
        }
        case OP.FUNCTION_ARGUMENTS: {   // for an argument encoder, which the guest waits for
          const fn = obj(gi(), 'function'), reply = gi(), cap = gi();
          need(st, reply, cap, 'an argument layout\'s reply');
          const stages = argumentsIn(fn.f.type === 3 ? 'compute' : 'render', [fn]), words = layoutWords(stages[0]?.buffers ?? []);
          if (words.length * 4 > cap) throw new Drop('shader', `argument buffers of ${fn.what}: ${words.length} words of layout`);
          write(st, reply, new Uint8Array(new Uint32Array(words).buffer), 'an argument layout\'s reply');
          break;
        }
        case OP.COMPUTE_PIPELINE_NEW: {
          const id = gi(), fn = obj(gi(), 'function');
          const linked = linkedFunctions();
          if (env.XNU_GPU_LIBLOG) log(`[gpu] ${st.who}: compute pipeline ${fn.name} (function type ${fn.f.type}, linked ${linked.map((l) => l.fn.name).join(',')})`);
          keep(id, { kind: 'compute', what: fn.name, fn, linked, variants: new Map() });
          break;
        }
        case OP.RENDER_PIPELINE_NEW: {
          const id = gi(), vs = obj(gi(), 'function'), fsId = gi(), fs = fsId ? obj(fsId, 'function') : null, ncolor = gi();
          const colors = [];
          for (let i = 0; i < 8; i++) {
            const col = { pixel_format: gi(), blending: !!gi(), rgb_op: gi(), alpha_op: gi(), src_rgb: gi(), dst_rgb: gi(),
              src_alpha: gi(), dst_alpha: gi(), write_mask: gi() };
            if (i < ncolor) colors.push(col);
          }
          const depthFormat = gi(), stencilFormat = gi(), samples = gi();
          const nattr = gi(), attrs = [];
          for (let i = 0; i < nattr; i++) attrs.push({ index: gi(), format: gi(), offset: gi(), buffer_index: gi() });
          const nlayout = gi(), layouts = [];
          for (let i = 0; i < nlayout; i++) layouts.push({ index: gi(), stride: gi(), step_function: gi(), step_rate: gi() });
          let vd;
          if (nattr || nlayout) {
            const L = [], A = [];
            for (const l of layouts) L[l.index] = { stride: l.stride, step_function: l.step_function, step_rate: l.step_rate };
            for (const a of attrs) A[a.index] = { format: a.format, offset: a.offset, buffer_index: a.buffer_index };
            vd = { layouts: Array.from(L, (x) => x ?? { stride: 0, step_function: 1, step_rate: 1 }),
              attributes: Array.from(A, (x) => x ?? { format: 0, offset: 0, buffer_index: 0 }) };
          }
          keep(id, { kind: 'render', what: `${vs.name}+${fs?.name ?? ''}`, vs, fs, colors, depthFormat, stencilFormat, samples, vd, linked: linkedFunctions(), variants: new Map() });
          break;
        }
        case OP.DEPTH_STENCIL_NEW: {
          const id = gi(), cmp = gi(), write = !!gi();
          const face = () => { const on = gi(), c2 = gi(), fail = gi(), dfail = gi(), pass2 = gi(), rmask = gi(), wmask = gi();
            return on ? { compare: COMPARE[c2] ?? 'always', failOp: STENCIL_OP[fail] ?? 'keep', depthFailOp: STENCIL_OP[dfail] ?? 'keep', passOp: STENCIL_OP[pass2] ?? 'keep', rmask, wmask } : null; };
          const front = q < p + clen ? face() : null, back = q < p + clen ? face() : null;
          keep(id, { kind: 'depthStencil', what: 'depth state', compare: COMPARE[cmp] ?? 'always', write, front, back });
          break;
        }

        case OP.RENDER_BEGIN: {
          endPass();
          rs = { dead: 'the pass did not begin' };
          const ncolor = gi(), colorAttachments = [];
          const targets: any[] = [], at: any = [];   // at: attachment -> { t, level, slice, mip size }
          for (let i = 0; i < ncolor; i++) {
            const tid = gi(), level = gi(), slice = gi(), load = gi(), store = gi(), r = gd(), gg = gd(), b = gd(), a = gd();
            if (!tid) { colorAttachments.push(null); continue; }
            const t = obj(tid, 'texture'), base = useTexture(t);
            if (!t.F.render) throw new Drop('format', `${t.what} as a target: ${t.format} is not one`);
            colorAttachments.push({ view: viewOf(t, t.kind === 'view' ? { baseMipLevel: t.level0 + level, mipLevelCount: 1, baseArrayLayer: t.slice0 + slice, arrayLayerCount: 1, dimension: '2d' } : { baseMipLevel: level, mipLevelCount: 1, baseArrayLayer: slice, arrayLayerCount: 1, dimension: '2d' }),
              loadOp: load === 2 ? 'clear' : 'load', storeOp: 'store', clearValue: { r, g: gg, b, a } });
            targets.push(t); markWritten(t);
            const lv = (t.level0 ?? 0) + level, sl = (t.slice0 ?? 0) + slice;
            at[i] = { t, level: lv, slice: sl, w: Math.max(1, base.w >> lv), h: Math.max(1, base.h >> lv) };
          }
          const did = gi(), dload = gi(), dstore = gi(), clearDepth = gd();
          const sid = q < p + clen ? gi() : 0, sload = sid ? gi() : 0, sstore = sid ? gi() : 0, clearStencil = sid ? gi() : 0;
          let depthStencilAttachment, dsv = null;
          if (did || sid) {
            // one WebGPU attachment: both aspects of one texture, or the one there is
            dsv = obj(did || sid, 'texture');
            if (did && sid && texOf(obj(sid, 'texture')) !== texOf(dsv)) throw new Drop('pass', `depth (${dsv.what}) and stencil (${obj(sid, 'texture').what}) in two textures: WebGPU has one attachment`);
            const t = useTexture(dsv), hasDepth = t.format !== 'stencil8', hasStencil = t.format.includes('stencil'), l0 = dsv.level0 ?? 0, s0 = dsv.slice0 ?? 0;
            depthStencilAttachment = { view: t.gpu.createView({ baseMipLevel: l0, mipLevelCount: 1, baseArrayLayer: s0, arrayLayerCount: 1, dimension: '2d' }),
              ...(hasDepth ? { depthLoadOp: did && dload === 2 ? 'clear' : 'load', depthStoreOp: 'store', depthClearValue: clearDepth } : {}),
              ...(hasStencil ? { stencilLoadOp: sid && sload === 2 ? 'clear' : 'load', stencilStoreOp: 'store', stencilClearValue: clearStencil } : {}) };
            at.depth = { t: dsv, level: l0, slice: s0 };
            markWritten(dsv);
          }
          pass = E().beginRenderPass({ colorAttachments, depthStencilAttachment }); passKind = 'render';
          if (regionLog && at[0]) { const g = at[0].t.rg ??= { passes: 0, clears: 0, draws: 0, area: 0, x0: 1e9, y0: 1e9, x1: 0, y1: 0 }; g.passes++; if (colorAttachments[0]?.loadOp === 'clear') g.clears++; }
          rs = { targets, desc: { colorAttachments, depthStencilAttachment }, at, scope: new Map(),
            parts: [...at.filter(Boolean), ...(at.depth ? [at.depth] : [])].map((x) => ({ base: texOf(x.t), l0: x.level, l1: x.level + 1, s0: x.slice, s1: x.slice + 1 })),
            depth: dsv ? texOf(dsv) : null, stencilRef: 0, bind: [{}, {}, {}].map(() => ({ buffers: new Map(), textures: new Map(), samplers: new Map() })),
            pipeline: null, ds: null, cull: 'none', front: 'cw', blend: null };
          break;
        }
        case OP.SET_RENDER_PIPELINE: rs.pipeline = obj(gi(), 'render pipeline'); break;
        case OP.SET_DEPTH_STENCIL: {
          const id = gi(); rs.ds = id ? obj(id, 'depth stencil') : null;
          const { front: f, back: b } = rs.ds ?? {};
          if (f && b && (f.rmask !== b.rmask || f.wmask !== b.wmask)) dropped(st, 'pipeline', 'stencil masks that differ between front and back: WebGPU has one pair, the front\'s is used');
          break;
        }
        case OP.SET_CULL: rs.cull = CULL[gi()] ?? 'none'; break;
        case OP.SET_WINDING: rs.front = gi() === 1 ? 'ccw' : 'cw'; break;   // MTLWinding: clockwise 0, counter-clockwise 1
        case OP.SET_STENCIL_REFERENCE: {
          const f = gi(), b = gi();
          if (f !== b) dropped(st, 'pipeline', `stencil references ${f} (front) and ${b} (back): WebGPU has one, ${f} is used`);
          rs.stencilRef = f; pass.setStencilReference(f); break;
        }
        case OP.SET_BLEND_COLOR: rs.blend = [gd(), gd(), gd(), gd()]; pass.setBlendConstant(rs.blend); break;
        case OP.SET_VIEWPORT: { const x = gd(), y = gd(), w = gd(), hh = gd(), zn = gd(), zf = gd(); rs.viewport = [x, y, w, hh, Math.max(0, Math.min(zn, zf)), Math.min(1, Math.max(zn, zf))]; pass.setViewport(...rs.viewport); break; }
        case OP.SET_SCISSOR: rs.scissor = [gi(), gi(), gi(), gi()]; pass.setScissorRect(...rs.scissor); break;
        case OP.SET_BUFFER: case OP.SET_BYTES: case OP.SET_TEXTURE: case OP.SET_SAMPLER: {
          const stage = gi(), index = gi();
          const B = (stage === 2 ? cs : rs)?.bind[stage];
          if (!B) throw new Drop('command', `argument set outside an encoder (op ${op})`);
          if (op === OP.SET_BUFFER) {
            const id = gi(), off = gi();
            B.buffers.delete(index); if (id) B.buffers.set(index, { buf: obj(id, 'buffer'), off });
          } else if (op === OP.SET_BYTES) {
            const bytes = gs();
            const size4 = Math.max(16, align(bytes.length, 16));
            B.buffers.set(index, { buf: { kind: 'bytes', size: bytes.length, size4, data: bytes }, off: 0 });
          } else if (op === OP.SET_TEXTURE) {
            const id = gi();
            B.textures.delete(index);   // what cannot be bound leaves the slot empty, not as it was
            if (id) {
              const t = find(id, 'texture');
              if (t.refused) dropped(st, 'binding', `texture ${id} (${t.what}) bound though refused: ${t.refused.reason}`); else B.textures.set(index, t);
            }
          } else {
            const id = gi(); B.samplers.delete(index); if (id) B.samplers.set(index, obj(id, 'sampler'));
          }
          break;
        }
        case OP.DRAW: case OP.DRAW_INDEXED: {
          let prim, vstart = 0, count, inst, binst, ib = null, itype = 0, ioff = 0, bvertex = 0;
          if (op === OP.DRAW) { prim = gi(); vstart = gi(); count = gi(); inst = gi(); binst = gi(); }
          else { prim = gi(); count = gi(); itype = gi(); ib = obj(gi(), 'buffer'); ioff = gi(); inst = gi(); bvertex = Number(BigInt.asIntN(64, g())); binst = gi(); }
          if (!rs?.pipeline) throw new Drop('pipeline', 'a draw without a pipeline (refused earlier)');
          const bind = yield* withArguments(rs.pipeline, rs.bind);
          const format = ib ? (itype === 0 ? 'uint16' : 'uint32') : null, v = renderVariant(rs, prim, format, bind);
          if (v.state.pending) yield* wait(v.state);
          if (dirty() && stale([...memoryOf(v, bind), ...(ib ? [ib] : [])])) yield* sync();
          if (v.fetched.length) {
            const odd = prim === 4 ? renderVariant({ ...rs, front: rs.front === 'cw' ? 'ccw' : 'cw' }, prim, format, bind) : v;   // a strip's odd triangle alone has the other winding
            if (odd.state.pending) yield* wait(odd.state);
            drawFetching(v, odd, bind, prim, vstart, count, inst || 1, binst, ib, itype, ioff, bvertex); regionDraw(prim, count, inst, ib); stats.draws++; st.n.draws++; break;
          }
          st.drawing = rs.pipeline.what;
          const sub = hazards(v, bind, false);
          pass.setPipeline(pipelineOf(v));
          bindGroups(pass, v, bind, { base_vertex: bvertex || vstart, base_instance: binst }, null, sub);
          if (ib) { useBuffer(ib, ioff, ioff + count * (itype === 0 ? 2 : 4)); pass.setIndexBuffer(ib.gpu, itype === 0 ? 'uint16' : 'uint32', ioff); pass.drawIndexed(count, inst || 1, 0, bvertex, binst); }
          else pass.draw(count, inst || 1, vstart, binst);
          regionDraw(prim, count, inst, ib); stats.draws++; st.n.draws++;
          break;
        }
        case OP.RENDER_END: endPass(); rs = null; break;

        case OP.COMPUTE_BEGIN:
          endPass();
          pass = E().beginComputePass(); passKind = 'compute';
          cs = { bind: [{}, {}, {}].map(() => ({ buffers: new Map(), textures: new Map(), samplers: new Map() })), pipeline: null, tgmem: [] };
          break;
        case OP.SET_COMPUTE_PIPELINE: cs.pipeline = obj(gi(), 'compute pipeline'); break;
        case OP.SET_THREADGROUP_MEMORY: { const i = gi(); cs.tgmem[i] = gi(); break; }
        case OP.DISPATCH_THREADS: case OP.DISPATCH_GROUPS: {
          const gx = gi(), gy = gi(), gz = gi(), tx = gi(), ty = gi(), tz = gi();
          const threads = op === OP.DISPATCH_THREADS;
          const groups = threads ? [Math.ceil(gx / tx), Math.ceil(gy / ty), Math.ceil(gz / tz)] : [gx, gy, gz];
          const nonUniform = threads && (gx % tx || gy % ty || gz % tz);
          if (!cs?.pipeline) throw new Drop('pipeline', 'a dispatch without a pipeline (refused earlier)');
          const bind = yield* withArguments(cs.pipeline, cs.bind);
          if (!pass) { pass = E().beginComputePass(); passKind = 'compute'; }
          const v = computeVariant(cs, [tx, ty, tz], !!nonUniform, bind);
          if (v.state.pending) yield* wait(v.state);
          if (dirty() && stale(memoryOf(v, bind))) { yield* sync(); pass = E().beginComputePass(); passKind = 'compute'; }
          const sub = hazards(v, bind, true);
          pass.setPipeline(pipelineOf(v));
          bindGroups(pass, v, bind, {}, null, sub);
          if (captured(st)) log(`[gpu] capture ${st.who}: dispatch ${cs.pipeline.what} ${groups} of ${[tx, ty, tz]}, textures ${[...bind[2].textures].map(([i, t]) => `${i}: ${t.what}`).join('; ')}`);
          pass.dispatchWorkgroups(...groups);
          stats.dispatches++; st.n.dispatches++;
          break;
        }
        case OP.COMPUTE_END: endPass(); cs = null; break;

        case OP.BLIT_FILL: {
          const b = obj(gi(), 'buffer'), off = gi(), n = gi(), value = gi() & 0xff;
          inBuffer(b, off, n); endPass();
          if (value === 0 && off % 4 === 0 && n % 4 === 0) { if (stale([b])) yield* sync(); E().clearBuffer(useBuffer(b, off, off + n).gpu, off, n); }
          else {
            if (written.has(b) || stale([b])) yield* sync();
            const a0 = off & ~3, a1 = align(off + n, 4);
            useBuffer(b, a0, a1);
            const sb = device.createBuffer({ size: a1 - a0, usage: GU.COPY_SRC, mappedAtCreation: true });
            const t = new Uint8Array(sb.getMappedRange());
            const head = bytes(st, b.h + a0, Math.min(a1, b.size) - a0, b.what); t.set(head); t.fill(value, off - a0, off - a0 + n); sb.unmap();
            E().copyBufferToBuffer(sb, 0, b.gpu, a0, a1 - a0); post.push(() => sb.destroy());
          }
          wrote(b, off, off + n);
          break;
        }
        case OP.BLIT_B2B: {
          const s = obj(gi(), 'buffer'), so = gi(), d = obj(gi(), 'buffer'), dO = gi(), n = gi();
          inBuffer(s, so, n); inBuffer(d, dO, n); endPass();
          if (stale([s, d])) yield* sync();
          if (so % 4 || dO % 4 || n % 4) {   // not words: in memory
            yield* sync();
            write(st, d.h + dO, bytes(st, s.h + so, n, s.what), d.what); seen.delete(d);
          } else if (s === d) {
            const c = device.createBuffer({ size: n, usage: GU.COPY_SRC | GU.COPY_DST }); post.push(() => c.destroy());
            useBuffer(d, dO, dO + n); E().copyBufferToBuffer(useBuffer(s, so, so + n).gpu, so, c, 0, n); E().copyBufferToBuffer(c, 0, d.gpu, dO, n); wrote(d, dO, dO + n);
          } else { E().copyBufferToBuffer(useBuffer(s, so, so + n).gpu, so, useBuffer(d, dO, dO + n).gpu, dO, n); wrote(d, dO, dO + n); }
          break;
        }
        case OP.BLIT_B2T: {
          const s = obj(gi(), 'buffer'), so = gi(), bpr = gi(), bpi = gi(), w = gi(), hh = gi(), d = gi(), tv = obj(gi(), 'texture'),
            slice = gi(), level = gi(), x = gi(), y = gi(), z = gi();
          inBuffer(s, so, spanOf(tv, w, hh, d, bpr, bpi)); endPass();
          if (written.has(s) || stale([s])) yield* sync();
          // from guest memory (WebGPU's buffer copies need 256-byte rows; writeTexture does not)
          const t = useTexture(tv);
          flush();
          upload(t, { x, y, z, w, hh, d, level: level + (tv.level0 ?? 0), slice: slice + (tv.slice0 ?? 0), h: s.h + so, bpr, bpi });
          { const own = t.sh?.ver === t.ver; markWritten(t); if (own) t.sh.ver = t.ver; }
          break;
        }
        case OP.BLIT_T2B: {
          const tv = obj(gi(), 'texture'), slice = gi(), level = gi(), x = gi(), y = gi(), z = gi(), w = gi(), hh = gi(), d = gi(),
            b = obj(gi(), 'buffer'), off = gi(), bpr = gi(), bpi = gi();
          inBuffer(b, off, spanOf(tv, w, hh, d, bpr, bpi)); endPass();
          if (written.has(b) || stale([b, texOf(tv)])) yield* sync();
          download(useTexture(tv), { x, y, z, w, h: hh, d, level: level + (tv.level0 ?? 0), slice: slice + (tv.slice0 ?? 0), to: b.h + off, bpr, bpi });
          break;
        }
        case OP.BLIT_T2T: {
          const sv = obj(gi(), 'texture'), ss = gi() + (sv.slice0 ?? 0), sl = gi() + (sv.level0 ?? 0), sx = gi(), sy = gi(), sz = gi(), w = gi(), hh = gi(), d = gi(),
            tv = obj(gi(), 'texture'), ds = gi() + (tv.slice0 ?? 0), dl = gi() + (tv.level0 ?? 0), dx = gi(), dy = gi(), dz = gi();
          endPass();
          if (stale([texOf(sv), texOf(tv)])) yield* sync();
          const s = useTexture(sv), t = useTexture(tv), from = { texture: s.gpu, mipLevel: sl, origin: [sx, sy, s.type === 7 ? sz : ss] }, to = { texture: t.gpu, mipLevel: dl, origin: [dx, dy, t.type === 7 ? dz : ds] };
          if (s.format.replace('-srgb', '') !== t.format.replace('-srgb', '')) throw new Drop('format', `copy of ${s.what} to ${t.what}: WebGPU copies between equal formats`);
          if (s === t && sl === dl) {   // within one texture: by way of another
            const c = device.createTexture({ size: [w, hh, d], format: s.format, dimension: s.type === 7 ? '3d' : '2d', usage: TU.COPY_SRC | TU.COPY_DST }); post.push(() => c.destroy());
            E().copyTextureToTexture(from, { texture: c }, [w, hh, d]); E().copyTextureToTexture({ texture: c }, to, [w, hh, d]);
          } else E().copyTextureToTexture(from, to, [w, hh, d]);
          markWritten(t);
          break;
        }
        case OP.GENERATE_MIPMAPS: { endPass(); const t = useTexture(obj(gi(), 'texture')); mipmaps(E(), t); markWritten(t); break; }
        default:
          throw new Drop('command', `unknown op ${op}`);
        }
      } catch (e) {
        const draw = op === OP.DRAW || op === OP.DRAW_INDEXED, disp = op === OP.DISPATCH_THREADS || op === OP.DISPATCH_GROUPS;
        if (draw) st.n.droppedDraws++; else if (disp) st.n.droppedDispatches++;
        const kind = e instanceof Drop ? e.kind : /^shader: /.test(e.message) ? 'shader' : /^pipeline: /.test(e.message) ? 'pipeline' : 'command';
        dropped(st, kind, `op ${op}: ${e.message}`, () => ({ op, at: p, seq: Number(seq), work: draw ? 'draw' : disp ? 'dispatch' : 'command',
          pipeline: rs?.pipeline?.what ?? cs?.pipeline?.what, batch: base64(cmds.subarray(0, 1 << 18)) }));
        fail(st, arena, `op ${op}: ${e.message}`);
        if (rs && !rs.dead && !pass && passKind === null && rs.desc) resume();   // a split that failed half way
        if (trace) log(String(e.stack));
      }
      p += clen;
    }
    endPass();
    stats.commands += n;

    collect();
    if (trace) log(`[gpu] batch ${seq}: submit (${readbacks} readbacks)`);
    sendTransient();
    if (enc) queue.submit([enc.finish()]);
    // a validation error drops the whole command buffer: whose it was (the answer comes later, the batch does not wait)
    reportErrors();
    st.n.batches++; st.n.commands += n;
    const finish = () => {
      for (const b of destroyLater) b.destroy();
      for (const c of chunks) if (c.size === CHUNK && transientPool.length < 8) transientPool.push(c); else c.gpu.destroy();   // (the queue has taken what it reads: a write to it later comes after)
      cur = null;
      if (owned(st, arena, 512) && dv().getUint32(arena, true) === MAGIC) dv().setBigUint64(arena + 16, seq, true);   // done_seq
      stats.batches++;
      stats.ms += performance.now() - t0;
      if (trace) log(`[gpu] batch ${seq}: ${n} commands, ${(performance.now() - t0).toFixed(2)} ms`);
    };
    // nothing to read back: what the guest can observe next (a readback, a later batch) is ordered after this
    // work on the queue anyway, so the batch is complete for the guest once submitted
    if (!readbacks) { for (const f of post) f(); finish(); return null; }
    stats.readbackBatches++;
    return (async () => {
      const tw = performance.now();
      for (const f of maps) await f();
      for (const f of post) f();
      await queue.onSubmittedWorkDone();
      stats.waitMs += performance.now() - tw;
      finish();
    })();
  }

  // ---- pipeline variants: AirWgsl compiles per pipeline + bindings ----
  function bindingsJson(bind, stages) {
    return sortBindings(stages.map((s) => {
      const B = bind[s];
      return { stage: STAGES[s], buffers: [...B.buffers.keys()],
        textures: [...B.textures].map(([index, t]) => ({ index, texture_type: t.type ?? 2, pixel_format: t.mtlFormat, mips: t.levels ?? t.mips ?? 1,
          sample_count: (t.kind === 'view' ? t.parent : t).samples })),
        samplers: [...B.samplers].map(([index, s]) => ({ index, ...s.slot })) };
    }));
  }
  function moduleBlob(stages, linked = []) {
    // the pipeline's modules, concatenated (AirWgsl takes ranges of one blob); then the functions linked into its stages
    const fns = [...stages, ...linked.map((l) => l.fn)], parts = fns.map((f) => f.lib.bytes.subarray(f.f.off, f.f.off + f.f.len));
    const blob = new Uint8Array(parts.reduce((a, b) => a + b.length, 0));
    let at = 0;
    const mods = fns.map((f, i) => { const m = { off: at, len: parts[i].length, function: f.name, function_type: f.f.type, constants: f.constants ?? [], ...(i >= stages.length ? { link: f.link, stage: linked[i - stages.length].stage } : {}) }; blob.set(parts[i], at); at += parts[i].length; return m; });
    return { blob, mods };
  }
  // ---- argument buffers: where a pipeline's stages find handles in them (AirWgsl's passes::arguments), kept like translations
  const kIndirect = enc.encode('air.indirect_buffer');
  const declaresArguments = (fn) => {   // a string in the module's metadata
    if (fn.indirect === undefined) {
      const b = fn.lib.bytes.subarray(fn.f.off, fn.f.off + fn.f.len); let at = -1; fn.indirect = false;
      while ((at = b.indexOf(kIndirect[0], at + 1)) >= 0) if (kIndirect.every((x, i) => b[at + i] === x)) { fn.indirect = true; break; }
    }
    return fn.indirect;
  };
  function argumentsIn(kind, fns, linked = []) {
    if (!aw?.m2w_arguments || !fns.some(declaresArguments)) return [];
    const { blob, mods } = moduleBlob(fns, linked), req = enc.encode(JSON.stringify({ arguments: true, kind, modules: mods }));
    const key = translationKey(awHash, req, blob);
    let r = cache ? cacheGet(key) : null;
    if (!r) { r = awCall('m2w_arguments', req, blob); cache?.set(key, JSON.stringify(r)); }
    if (!r.ok) return [];   // the compile says why
    return r.stages;
  }
  const argumentPaths = (P) => (P.arguments ??= argumentsIn(P.fn ? 'compute' : 'render', P.fn ? [P.fn] : P.fs ? [P.vs, P.fs] : [P.vs], P.linked)
    .filter((s) => s.paths.length).map((s) => ({ stage: STAGES.indexOf(s.stage), paths: s.paths })));
  // an argument buffer's layout as words: tables (the function's, then those its pointers lead to) of {index or -1, size, align, n, n x member}
  function layoutWords(buffers) {
    const KIND = ['buffer', 'texture', 'sampler', 'constant'], tables = buffers.map((b) => ({ index: b.index, l: b })), out = [];
    for (let i = 0; i < tables.length; i++) {
      const { index, l } = tables[i];
      out.push(index, l.size, l.align, l.members.length);
      for (const m of l.members) {
        let nested = 0;
        if (m.nested) { tables.push({ index: 0xffffffff, l: m.nested }); nested = tables.length - 1; }
        out.push(m.id, m.count, KIND.indexOf(m.kind === 'table' ? 'buffer' : m.kind) + 1, m.offset, m.stride, nested);   // kind 0: another
      }
    }
    return [tables.length, ...out];
  }
  const recorded = new Set();
  function compile(req, blob) {
    stats.compiles++;
    Object.assign(req, facts);
    if (math) { req.math = math; req.fast_math = true; }
    const reqBytes = enc.encode(JSON.stringify(req));
    // the translation cache: AirWgsl's answer by (translator build, request incl. constants and bindings, AIR bytes)
    const key = translationKey(awHash, reqBytes, blob);
    // in this process: the WebGPU objects of a translation already made (frameworks create equal pipelines again)
    const done = compiled.get(key);
    // the request as a template for pre-translation (gpu/metal2webgpu/scan/pretranslate.ts), once each: function names
    // instead of AIR bytes, no device fields. Hits too: a boot's list is all it asked for
    const record = () => {
      if (!cache?.record || recorded.has(key)) return;
      recorded.add(key);
      const { features, limits, wgsl_language_features, math: m_, fast_math: f_, ...rest } = req;
      cache.record(JSON.stringify({ ...rest, modules: req.modules.map(({ off, len, ...m }) => m) }));
    };
    if (done) {
      if (done.warm) { done.warm = false; stats.cacheHits++; record(); } else stats.memoHits++;   // warm: made ahead, from the cache
      if (done.refused) throw new Error(done.refused);
      return done;
    }
    const t0 = performance.now();
    let r = cache ? cacheGet(key) : null;
    if (r) stats.cacheHits++;
    else {
      r = awCall('m2w_compile', reqBytes, blob);
      stats.translateMs += performance.now() - t0;
      if (cache) { stats.cacheMisses++; cache.set(key, JSON.stringify(r)); }
    }
    record();
    if (!r.ok) {
      compiled.set(key, { refused: `shader: ${r.refusal ?? r.error}` });
      cache?.keepRefused?.(key, reqBytes, blob);
      // the first refusals with the constants they were translated with (function-constant gaps show there)
      if (stats.refusals++ < 20) {
        const cs = req.modules.map((m) => `${m.function}{${(m.constants ?? []).map((c) => `${c.name ?? c.index}:${c.data_type}=${c.value.join('.')}`).join(' ')}}`);
        log(`[gpu] refused with constants ${cs.join(' ')}`);
      }
      throw new Error(`shader: ${r.refusal ?? r.error}`);
    }
    return objectsOf(key, r);
  }
  // a translation's WebGPU modules and layouts
  function objectsOf(key, r) {
    // framebuffer fetch: the attachments the fragment function reads, from snapshots (drawFetching)
    const fetched = [...new Set(r.layout.flatMap((g) => g.entries).map((e) => /^FetchSnapshot \{ attachment: (\d+) \}$/.exec(e.source.kind)).filter(Boolean).map((m) => Number(m[1])))];
    if (r.passes.some((p) => p !== 'direct' && !(fetched.length && p.startsWith('PerPrimitive ')))) throw new Drop('shader', `pass plan ${r.passes} not supported yet`);
    if (trace) for (const s of r.wgsl) log(`[gpu] WGSL ${s.stage}:\n${s.source}`);
    const layouts = r.layout.map((g) => device.createBindGroupLayout({ entries: g.entries.map((e) => {
      const x: Record<string, any> = { binding: e.binding, visibility: e.visibility };
      const R = e.resource;
      if (R.kind === 'buffer') x.buffer = { type: R.type, hasDynamicOffset: false, minBindingSize: 0 };
      else if (R.kind === 'sampler') x.sampler = { type: R.type };
      else if (R.kind === 'texture') x.texture = { sampleType: R.sample_type, viewDimension: R.view_dimension, multisampled: R.multisampled };
      else x.storageTexture = { access: R.access, format: R.format, viewDimension: R.view_dimension };
      return x;
    }) }));
    const groupIndex = new Map<number, number>(r.layout.map((g, i) => [g.group, i]));
    const maxGroup = Math.max(-1, ...r.layout.map((g) => g.group));
    const bgls = [];
    for (let g = 0; g <= maxGroup; g++) bgls.push(groupIndex.has(g) ? layouts[groupIndex.get(g)!] : device.createBindGroupLayout({ entries: [] }));
    const modules = Object.fromEntries(r.wgsl.map((s) => [s.stage, { module: device.createShaderModule({ code: s.source }), entryPoint: s.entry_point }]));
    const out = { r, key, fetched, bgls, layout: device.createPipelineLayout({ bindGroupLayouts: bgls }), modules };
    compiled.set(key, out);
    return out;
  }
  const compiled = new Map(), pipelines = new Map();   // translation key -> WebGPU modules/layouts; + state -> { pipeline, pending, error }
  // the pipeline of a translation and a state (null: compute), compiled by the host in the background
  function startPipeline(c, state) {
    const key = state ? c.key + JSON.stringify(state) : c.key;
    let p = pipelines.get(key);
    if (p) return p;
    p = { pipeline: null, pending: null, error: null };
    pipelines.set(key, p);
    const t0 = performance.now(), done = () => { p.pending = null; const ms = performance.now() - t0; stats.pipelines++; stats.pipelineMs += ms; stats.pipelineMax = Math.max(stats.pipelineMax, ms); };
    try {
      const made = state ? device.createRenderPipelineAsync({ layout: c.layout, vertex: c.modules.vertex, primitive: state.primitive, multisample: state.multisample,
        // without a fragment function nothing is written, but the pass's color attachments are the pipeline's too
        ...(c.modules.fragment ? { fragment: { ...c.modules.fragment, targets: state.targets } } : state.targets.some(Boolean) ? { fragment: { module: emptyFragment(), entryPoint: 'none', targets: state.targets.map((t) => t && { format: t.format, writeMask: 0 }) } } : {}), ...(state.depthStencil ? { depthStencil: state.depthStencil } : {}) })
        : device.createComputePipelineAsync({ layout: c.layout, compute: c.modules.compute });
      p.pending = made.then((x) => { p.pipeline = x; done(); }, (e) => { p.error = e; stats.pipelineErrors++; done(); });
    } catch (e) { p.error = e; }
    if (!warming) cache?.recordPipeline?.(JSON.stringify({ key: c.key, state }));
    return p;
  }
  let noFragment = null;
  const emptyFragment = () => (noFragment ??= device.createShaderModule({ code: '@fragment fn none() {}' }));
  const pipelineOf = (v) => { if (v.state.error) throw new Error(`pipeline: ${v.state.error.message.split('\n')[0].slice(0, 200)}`); return v.state.pipeline; };
  const waitFor = (p) => { const t0 = performance.now(); stats.pipelineWaits++; return p.pending.then(() => { stats.pipelineWaitMs += performance.now() - t0; }); };
  // the pipelines an earlier run made, or the pack names (pretranslate.mjs): compiled before they are drawn with
  let warming = false;
  function warm() {
    const seen = new Set(), all = [], t0 = performance.now();
    for (const line of cache?.recipes?.() ?? []) {
      if (performance.now() - t0 > 2000) break;   // parsing the WGSL is in this thread
      if (!line || seen.has(line)) continue;
      seen.add(line);
      try {
        const { key, state } = JSON.parse(line), r = cacheGet(key);
        if (!r?.ok) continue;
        warming = true;
        let c = compiled.get(key);
        if (!c) { c = objectsOf(key, r); c.warm = true; }
        const p = startPipeline(c, state);
        if (p.pending) all.push(p.pending);
      } catch { /* a recipe of another build: not for this one */ } finally { warming = false; }
    }
    stats.warmed = all.length;
    return Promise.all(all);
  }
  function computeVariant(cs, tpt, nonUniform, bind = cs.bind) {
    const P = cs.pipeline;
    const binds = bindingsJson(bind, [2]);
    const key = JSON.stringify([tpt, nonUniform, binds]);
    let v = P.variants.get(key);
    if (v) return v;
    const { blob, mods } = moduleBlob([P.fn], P.linked);
    const c = compile({ kind: 'compute', threads_per_threadgroup: tpt, non_uniform_grid: nonUniform, modules: mods, bindings: binds,
      threadgroup_memory: cs.tgmem.map((x) => x ?? 0) }, blob);
    v = { ...c, state: startPipeline(c, null) };
    P.variants.set(key, v);
    return v;
  }
  function renderVariant(rs, prim, indexed = null, bind = rs.bind) {
    const index = prim === 2 || prim === 4 ? indexed : null;
    const P = rs.pipeline;
    const binds = bindingsJson(bind, P.fs ? [0, 1] : [0]);
    const fmts = rs.targets.map((t) => t.format);
    const key = JSON.stringify([prim, index, binds, fmts, rs.depth?.format, rs.ds && [rs.ds.compare, rs.ds.write, rs.ds.front, rs.ds.back], rs.cull, rs.front]);
    let v = P.variants.get(key);
    if (v) return v;
    const { blob, mods } = moduleBlob(P.fs ? [P.vs, P.fs] : [P.vs], P.linked);
    const c = compile({ kind: 'render', modules: mods, bindings: binds, colors: P.colors, depth_format: P.depthFormat,
      stencil_format: P.stencilFormat, sample_count: P.samples, topology_class: TOPOLOGY_CLASS[prim] ?? 3, primitive_type: prim,
      vertex_descriptor: P.vd }, blob);
    v = { ...c, state: startPipeline(c, renderState(P.colors, { features, fmts, prim, samples: P.samples, cull: rs.cull, front: rs.front, index,
      depth: rs.depth ? { format: rs.depth.format, ds: rs.ds } : null })) };
    P.variants.set(key, v);
    return v;
  }
  // bind groups for a draw/dispatch from the variant's layout and the encoder's argument tables
  function bindGroups(pass, v, bind, draw, snapshots = null, subst = null) {
    const minAlign = device.limits.minStorageBufferOffsetAlignment ?? 256;
    const stageIx = (s) => STAGES.indexOf(s);
    // an unbound slot reads zero, as in Metal; RenderBox leaves slots of its general shader empty (so it does on a Mac): counted, no drop
    const empty = (what) => { stats.unbound++; const u = cur.st.unbound, k = `${what} of ${(cur.st.drawing ?? v.r.wgsl?.[0]?.entry_point ?? '')}`; u.set(k, (u.get(k) ?? 0) + 1); };
    const slot = (src) => {
      const B = bind[stageIx(src.stage)];
      const b = B?.buffers.get(src.index);
      return b ?? null;
    };
    v.r.layout.forEach((g, gi) => {
      const entries = g.entries.map((e) => {
        const s = e.source;
        if (s.kind === 'buffer') {
          const b = slot(s);
          if (!b) { empty(`${s.stage} buffer ${s.index}`); return { binding: e.binding, resource: { buffer: zeroBuffer() } }; }
          const base = b.off - (b.off % minAlign), mine = b.buf.kind === 'buffer';
          if (!mine && e.resource.type !== 'storage') { const t = cur.transient(b.buf); return { binding: e.binding, resource: { buffer: t.gpu, offset: t.at + base, size: b.buf.size4 - base } }; }
          const buf = mine ? cur.useBuffer(b.buf, base, b.buf.size4) : cur.ownBytes(b.buf);
          if (e.resource.type === 'storage' && mine) cur.wrote(b.buf, base, b.buf.size4);   // the shader may write it
          const gpu = e.resource.type !== 'storage' ? subst?.get(b.buf) ?? buf.gpu : buf.gpu;
          if (base >= buf.size4) { dropped(cur.st, 'binding', `${s.stage} buffer ${s.index}: offset ${b.off} past its ${buf.size} bytes, zeros instead`); return { binding: e.binding, resource: { buffer: zeroBuffer() } }; }
          return { binding: e.binding, resource: { buffer: gpu, offset: base, size: buf.size4 - base } };
        }
        if (s.kind === 'texture' || s.kind === 'texture_level') {
          const t = bind[stageIx(s.stage)].textures.get(s.index);
          if (!t) { empty(`${s.stage} texture ${s.index}`); return { binding: e.binding, resource: dummyTexture(e.resource) }; }
          const base = cur.useTexture(t);   // guest memory behind it: as it is now
          if (e.resource.kind === 'storage-texture' && e.resource.access !== 'read-only') cur.markWritten(t);
          const view = argumentView(t, e.resource, s.level, e.resource.kind === 'storage-texture' ? null : subst?.get(base));
          if (!view) { dropped(cur.st, 'binding', `${s.stage} texture ${s.index}: ${t.what} is not the ${e.resource.view_dimension} the shader reads, zeros instead`); return { binding: e.binding, resource: dummyTexture(e.resource) }; }
          return { binding: e.binding, resource: view };
        }
        if (s.kind === 'sampler') {
          const sm = bind[stageIx(s.stage)].samplers.get(s.index);
          if (!sm) { empty(`${s.stage} sampler ${s.index}`); return { binding: e.binding, resource: plainSampler(e.resource.type) }; }
          return { binding: e.binding, resource: samplerOf(sm, e.resource.type) };
        }
        if (s.kind === 'constant_sampler') return { binding: e.binding, resource: constantSampler(s, e.resource.type) };
        if (s.kind === 'uniforms') {
          const words = new Uint32Array(Math.max(4, align(s.size, 16) / 4));
          for (const f of s.fields) {
            const k = f.value.kind;
            let val = 0;
            if (k === 'base_vertex') val = draw.base_vertex ?? 0;
            else if (k === 'base_instance') val = draw.base_instance ?? 0;
            else if (k === 'residual_offset') { const b = slot(f.value); val = b ? b.off % minAlign : 0; }
            else if (k === 'buffer_length') { const b = slot(f.value); val = b ? Math.max(0, b.buf.size - b.off) : 0; }
            else throw new Drop('shader', `uniform ${k} not supported yet`);
            words[f.offset / 4] = val >>> 0;
          }
          const t = cur.transient({ data: new Uint8Array(words.buffer), size4: words.byteLength });
          return { binding: e.binding, resource: { buffer: t.gpu, offset: t.at, size: words.byteLength } };
        }
        if (snapshots && s.kind.startsWith('FetchSnapshot ')) return { binding: e.binding, resource: snapshots.get(Number(/\d+/.exec(s.kind)[0])).createView() };
        throw new Drop('shader', `binding source ${s.kind} not supported yet`);
      });
      pass.setBindGroup(g.group, device.createBindGroup({ layout: v.bgls[g.group], entries }));
      void gi;
    });
  }
  const samplerCache = new Map();
  const half = (b) => { const e = (b >> 10) & 31, m = b & 1023; return (b & 0x8000 ? -1 : 1) * (e === 31 ? (m ? NaN : Infinity) : e ? (1 + m / 1024) * 2 ** (e - 15) : m * 2 ** -24); };
  // an MSL constexpr sampler, as AirWgsl decodes its state word (airwgsl-js `sampler`)
  function constantSampler(src, type) {
    const k = String(src.encoding);
    if (!samplerCache.has(k)) {
      let d = src.sampler;
      if (!d) {   // an older airwgsl_js.wasm sends the word only, as a number (its low bits lost): a guess, said once
        if (!samplerCache.size) log('[gpu] constant samplers are guessed: this airwgsl_js.wasm does not decode them (rebuild it)');
        const linear = ((BigInt(src.encoding) >> 4n) & 3n) === 1n || ((BigInt(src.encoding) >> 6n) & 3n) === 1n ? 1 : 0;
        d = { min: linear, mag: linear, mip: 0, address: [0, 0, 0], anisotropy: 1, compare: 0, lod_min_bits: 0, lod_max_bits: 0x7bff };
      }
      samplerCache.set(k, { state: { min: d.min, mag: d.mag, mip: d.mip, address: d.address, aniso: d.anisotropy, compare: d.compare, lodMin: half(d.lod_min_bits), lodMax: half(d.lod_max_bits) } });
    }
    return samplerOf(samplerCache.get(k), type);
  }

  // ---- CPU access to surfaces (IOSurface lock/unlock, XNUWasmIOSurface.cpp) ----
  const surfaceTextures = (h, len) => {
    const r = [];
    for (const st of arenas.values()) for (const o of st.objects.values()) {
      if (o.kind !== 'texture') continue;
      const m = o.mirror?.h ?? o.backing?.h;
      if (m !== undefined && m >= h && m < h + len) r.push(o);
    }
    return r;
  };
  const surfaceHas = (h, n) => owned(null, h, n);
  // a texture whose memory the CPU wrote: the GPU's copy is replaced before its next use
  const regionLog = +env.XNU_GPU_REGION || 0;
  const detect = !!env.XNU_GPU_DETECT; let lastUp = null;
  function syncFromMemory(t) {
    t.memNewer = false; t.gpuNewer = false; t.drawn = true; t.ver++;
    if (t.held?.h === t.mirror?.h) t.held.data.set(u8().subarray(t.held.h, t.held.h + t.held.data.length));
    const m = t.mirror ?? t.backing;
    const rowBytes = Math.ceil(t.w / t.F.block[0]) * t.F.bytes;
    if (!surfaceHas(m.h, m.bpr * (t.h - 1) + rowBytes)) return;
    if (t.sh) t.sh.ver = t.sh.ver === t.ver - 1 ? t.ver : t.sh.ver;   // (the version this call has just made is of what comes now)
    if (!shadowed(null, t, 0, 0, t.w, t.h, m.h, m.bpr)) {
      const data0 = new Uint8Array(m.bpr * t.h);
      data0.set(new Uint8Array(memory(), m.h, m.bpr * (t.h - 1) + rowBytes));
      if (detect) lastUp = new Uint32Array(data0.buffer, 0, data0.length >> 2); stats.upBytes += data0.length; stats.upTexture += data0.length;
      let data = data0;
      if (t.F.up) data = t.F.up(data);
      queue.writeTexture({ texture: t.gpu }, data, { bytesPerRow: m.bpr, rowsPerImage: t.h }, [t.w, t.h, 1]);
    }
    stats.cpuUploads++;
  }
  // the GPU's copy of t into a staging buffer, on the queue after the batches still waiting; then f(src, row)
  function readTexture(t, f) {
    surfacePending++; inflight++;
    chain = chain.then(async () => {
      const row = align(t.w * t.bpp, 256);
      const sb = device.createBuffer({ size: row * t.h, usage: GU.COPY_DST | GU.MAP_READ });
      const e = device.createCommandEncoder();
      e.copyTextureToBuffer({ texture: t.gpu }, { buffer: sb, bytesPerRow: row, rowsPerImage: t.h }, [t.w, t.h, 1]);
      queue.submit([e.finish()]);
      await sb.mapAsync(MM.READ);
      f(new Uint8Array(sb.getMappedRange()), row);
      sb.unmap(); sb.destroy();
      stats.downBytes += t.w * t.bpp * t.h;
    }).catch((err) => log(`[gpu] surface read-back: ${err.message}`)).finally(() => { surfacePending--; inflight--; });
  }
  let surfacePending = 0;
  // IOSurface lock/unlock (XNUWasmIOSurface.cpp): 0 read lock, 3 write lock, 1 write unlock, 2 still busy?
  // XnuCpuMetal itself writes a surface under a write lock after each command buffer (a whole-texture getBytes,
  // skipped once the display shows that texture) and uploads it again when the surface's seed changed; so a write
  // lock does not read back (lazy), and a write unlock with no such getBytes in between compares the memory with
  // what it held when it went stale (t.shadow): what changed is the CPU's, merged over the GPU's pixels.
  function surfaceCpu(h, len, op) {
    if (op === 2) return surfacePending > 0;
    const ts = surfaceTextures(h, len);
    if (op === 3) { for (const t of ts) t.readSinceLock = false; return surfacePending > 0; }
    if (op === 0) {
      for (const t of ts.filter((x) => x.gpuNewer && x.mirror)) {
        readTexture(t, (src, row) => {
          if (!t.mirror) return;   // the surface went meanwhile
          writeParts(null, Array.from({ length: t.h }, (_, r) => [t.mirror.h + r * t.mirror.bpr, src.subarray(r * row, r * row + t.w * t.bpp)]), t.what);
          t.gpuNewer = false; t.shadow = null; stats.cpuReadbacks++;
        });
      }
      return surfacePending > 0;
    }
    if (op === 1) {
      for (const t of ts) {
        if (t.readSinceLock) continue;   // XnuCpuMetal's own copy back
        if (!t.mirror) { t.memNewer = true; t.gpuNewer = false; continue; }   // memory-backed: uploaded before its next use
        // memory was current: it is the newer copy now (uploaded at the texture's next use or display; XnuCpuMetal's
        // own seed check would do it only at its next use in Metal)
        if (!t.gpuNewer || !t.shadow) { t.memNewer = true; continue; }
        const m = t.mirror, shadow = t.shadow;
        readTexture(t, (src, row) => {
          // per 32-bit texel: the CPU's where the memory changed since it went stale, else the GPU's
          if (t.mirror !== m || !surfaceHas(m.h, m.bpr * t.h)) return;   // the surface went meanwhile
          const mem = u8(), n = t.w * t.bpp;
          const merged = new Uint8Array(m.bpr * t.h);
          let changed = 0;
          for (let r = 0; r < t.h; r++) {
            const a = m.h + r * m.bpr, o = r * m.bpr;
            for (let x = 0; x < n; x += 4) {
              const cpu = mem[a + x] !== shadow[o + x] || mem[a + x + 1] !== shadow[o + x + 1] || mem[a + x + 2] !== shadow[o + x + 2] ||
                mem[a + x + 3] !== shadow[o + x + 3];
              if (cpu) { changed++; merged.set(mem.subarray(a + x, a + x + 4), o + x); } else merged.set(src.subarray(r * row + x, r * row + x + 4), o + x);
            }
          }
          writeParts(null, [[m.h, merged]], t.what);
          queue.writeTexture({ texture: t.gpu }, merged, { bytesPerRow: m.bpr, rowsPerImage: t.h }, [t.w, t.h, 1]);
          t.gpuNewer = false; t.shadow = null; stats.cpuMerges++;
          if (trace) log(`[gpu] surface: ${changed} texels written by the CPU merged into the GPU's copy`);
        });
      }
    }
    return false;
  }

  // the display's swap: the texture whose memory is the surface at host address h and whose format is the surface's
  // (IOSurface FourCC); of several (more than one process or view of one surface) the one copied back to it last
  const SCANOUT_FORMATS = { 0x42475241: ['bgra8unorm', 'bgra8unorm-srgb'], 0x52476841: ['rgba16float'] };   // 'BGRA', 'RGhA'
  function scanoutTexture(h, w, hh, fmt) {
    const formats = SCANOUT_FORMATS[fmt >>> 0];
    if (!formats) return null;
    let best = null;
    for (const st of arenas.values()) for (const o of st.objects.values()) {
      if (o.kind === 'texture' && (o.backing?.h === h || o.mirror?.h === h) && o.w === w && o.h === hh && formats.includes(o.format) &&
        (!best || (o.mirror?.seq ?? 0) >= (best.mirror?.seq ?? 0))) best = o;
    }
    return best;
  }
  // A half-float surface as the 8-bit scanout: wasm_scanout.h's rule, so the host path and the kernel's copy path show
  // the same bytes (tests/gpu/present-format.test.ts compares all 65536 halves): negative and NaN 0, 1.0 and above
  // 255 (extended range is clipped, not tone mapped), else rounded to the nearest of 255 steps; alpha opaque. The
  // values are taken as display values already: no transfer function, no primaries conversion. Whether CoreAnimation's
  // half-float framebuffers hold display-encoded or linear values is NOT verified (their colour space is not looked at).
  // Tests on the bits: WGSL lets a compiler assume there are no NaNs.
  const HALF_WGSL = `
@group(0) @binding(0) var src: texture_2d<f32>;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  return vec4<f32>(f32(i & 1u) * 4.0 - 1.0, f32(i >> 1u) * 4.0 - 1.0, 0.0, 1.0);
}
fn q(x: f32) -> f32 {
  let u = bitcast<u32>(x);
  if (u >= 0x80000000u || u > 0x7f800000u) { return 0.0; }
  if (u >= 0x3f800000u) { return 1.0; }
  return floor(x * 255.0 + 0.5) / 255.0;
}
@fragment fn fs(@builtin(position) p: vec4<f32>) -> @location(0) vec4<f32> {
  let c = textureLoad(src, vec2<i32>(p.xy), 0);
  return vec4<f32>(q(c.r), q(c.g), q(c.b), 1.0);
}`;
  let halfPipe = null;
  // t's pixels into an 8-bit BGRA texture: the bytes themselves, or a half-float texture converted
  function showInto(e, t, dst) {
    if (t.format !== 'rgba16float') { e.copyTextureToTexture({ texture: t.gpu }, { texture: dst }, [t.w, t.h, 1]); return; }
    if (!halfPipe) {
      const module = device.createShaderModule({ code: HALF_WGSL });
      halfPipe = device.createRenderPipeline({ layout: 'auto', vertex: { module, entryPoint: 'vs' },
        fragment: { module, entryPoint: 'fs', targets: [{ format: 'bgra8unorm' }] } });
    }
    const pass = e.beginRenderPass({ colorAttachments: [{ view: dst.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] });
    pass.setPipeline(halfPipe);
    pass.setBindGroup(0, device.createBindGroup({ layout: halfPipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: t.gpu.createView({ baseMipLevel: 0, mipLevelCount: 1, dimension: '2d', baseArrayLayer: 0, arrayLayerCount: 1 }) }] }));
    pass.draw(3);
    pass.end();
  }
  let pixelsLast = -1e9, pixelsTimer = null, latest = null, shownInto = null;
  const rate = new FrameRate();
  function readPixels() {
    pixelsTimer = null; pixelsLast = performance.now();
    const t = latest; if (!t || !onPixels) return;
    const row = align(t.w * 4, 256);
    const sb = device.createBuffer({ size: row * t.h, usage: GU.COPY_DST | GU.MAP_READ });
    const e = device.createCommandEncoder();
    let from = t.gpu, tmp = null;
    if (t.format === 'rgba16float') {
      from = tmp = device.createTexture({ size: [t.w, t.h], format: 'bgra8unorm', usage: TU.RENDER_ATTACHMENT | TU.COPY_SRC });
      showInto(e, t, tmp);
    }
    e.copyTextureToBuffer({ texture: from }, { buffer: sb, bytesPerRow: row, rowsPerImage: t.h }, [t.w, t.h, 1]);
    queue.submit([e.finish()]);
    inflight++;
    chain = chain.then(async () => {
      await sb.mapAsync(MM.READ);
      tmp?.destroy();
      const src = new Uint8Array(sb.getMappedRange()), out = new Uint8Array(t.w * 4 * t.h);
      for (let r = 0; r < t.h; r++) out.set(src.subarray(r * row, r * row + t.w * 4), r * t.w * 4);
      sb.unmap(); sb.destroy();
      onPixels(out, t.w, t.h);
    }).catch((err) => log(`[gpu] scanout readback: ${err.message}`)).finally(() => inflight--);
  }
  function present(h, w, hh, bpr, fmt) {
    const t = scanoutTexture(h, w, hh, fmt);
    if (trace && !t) {
      const m = [];
      for (const st of arenas.values()) for (const o of st.objects.values()) if (o.kind === 'texture') m.push(`${o.w}x${o.h} ${o.format} backing 0x${(o.backing?.h ?? 0).toString(16)} mirror 0x${(o.mirror?.h ?? 0).toString(16)}`);
      log(`[gpu] display: surface at 0x${h.toString(16)} ${w}x${hh} (format ${fmt.toString(16)}) has no texture; textures: ${m.join(', ')}`);
    }
    if (!t || (!ctx && !onPixels)) return false;
    const t0 = performance.now();
    if (!t.scanout) { t.scanout = true; log(`[gpu] display: scanout from the GPU (texture ${w}x${hh} ${t.format})`); }
    const show = () => {
      if (t.memNewer) {   // the CPU drew into it after the GPU
        syncFromMemory(t);
        if (detect) {   // env XNU_GPU_DETECT=1: a CPU still writing the surface while it is shown (memory read again after the upload's copy)
          const m = t.mirror ?? t.backing, n = m.bpr * t.h, a = new Uint32Array(memory(), m.h, n >> 2), b = lastUp;
          stats.detCpuSyncs++;
          if (b && b.length === a.length) { for (let i = 0; i < a.length; i += 7) if (a[i] !== b[i]) { stats.detCpuTorn++; break; } }
        }
      }
      let same = false;
      if (ctx) {
        if (canvas.width !== w || canvas.height !== hh) { canvas.width = w; canvas.height = hh; }
        const e = device.createCommandEncoder();
        const picture = ctx.getCurrentTexture();   // the same one until the browser takes it
        same = picture === shownInto; shownInto = picture;
        showInto(e, t, picture);
        queue.submit([e.finish()]);
      }
      rate.present(!!t.drawn, same); t.drawn = false;
      if (regionLog && t.rg) { const g = t.rg; log(`[gpu] region: ${w}x${hh} passes ${g.passes} clears ${g.clears} draws ${g.draws} area ${(100 * g.area / (w * hh)).toFixed(1)}% bbox ${g.x1 > g.x0 ? ((g.x1 - g.x0) * (g.y1 - g.y0) * 100 / (w * hh)).toFixed(1) : 0}% [${g.x0},${g.y0} ${g.x1},${g.y1}]${g.list ? ' ' + g.list.join(' | ') : ''}`); t.rg = null; }
      latest = t;
      if (onPixels && !pixelsTimer) {
        const wait = Math.max(0, pixelsMs - (performance.now() - pixelsLast));
        if (wait === 0) readPixels(); else pixelsTimer = setTimeout(readPixels, wait);
      }
      stats.presents++;
      onPresent?.(w, hh);
    };
    if (inflight) chain = chain.then(show); else show();   // after the batches that drew it
    stats.presentMs += performance.now() - t0;
    return true;
  }

  const warmed = warm();
  // a saved machine's host GPU (gpustate.ts): everything the guest can name, in bytes; nothing may be under way (idle())
  const stateContext = { arenas, ranges, libraries, ended, device, facts, formatOf, formats: () => new Map([...formatMap].map(([v, f]) => [f, v])), busy: () => inflight > 0 || asides.size > 0,
    get mirrorSeq() { return mirrorSeq; }, set mirrorSeq(v) { mirrorSeq = v; }, get latest() { return latest; }, set latest(v) { latest = v; } };
  return {
    census: () => gpuCensus(stateContext),
    save: () => saveGpu(stateContext),
    load: (saved) => loadGpu(stateContext, saved),
    // the frame on the display once more (a resumed machine's, before it draws another)
    showAgain() { const t = latest, m = t?.mirror ?? t?.backing; return !!m && present(m.h, t.w, t.h, m.bpr, t.format === 'rgba16float' ? 0x52476841 : 0x42475241); },
    present,
    warmed,
    math,
    frameRate: () => rate.read(),
    drops,
    surfaceCpu,
    report,
    facts,
    // a displayed frame onPixels has not had yet: read it now; a Promise for it (null: none pending)
    flushPixels() {
      if (!pixelsTimer) return null;
      clearTimeout(pixelsTimer); readPixels();
      return chain;
    },
    submit(h, len, arena, seq) {
      const a = Number(arena);
      if (!a) { try { memoryRange(Number(h), Number(len), Number(seq)); } catch (e) { ranges.delete(Number(h)); log(`[gpu] memory range: ${e.stack ?? e}`); } return; }   // (the kernel's call: never thrown through)
      if (!arenas.has(a)) arenas.set(a, newArena(a));
      const st = arenas.get(a);
      const run = () => runBatch(st, Number(h), Number(len), a, BigInt(seq));
      if (st.aside || st.later.length) { st.later.push(run); return; }
      if (!inflight) {   // in order: run it now unless an earlier batch still waits on its readback
        let r = null;
        try { r = run(); } catch (e) { failed(e); }
        if (!r) return;
        inflight++;
        chain = r.catch(failed).finally(() => inflight--);
        return;
      }
      inflight++;
      chain = chain.then(run).catch(failed).finally(() => inflight--);
    },
    idle: async () => { for (;;) { await chain; if (!asides.size) return; await Promise.all(asides); } },
    // work that needs the event loop (a readback's mapAsync): the kernel's loop should yield soon
    busy: () => inflight > 0 || asides.size > 0,
    stats,
    device,
    // the WebGPU instance must outlive its devices (Dawn's Node binding: its event processing uses it; a collected
    // instance crashed the process in InstanceBase::ProcessEvents)
    instance: gpu,
  };
}

// a shader-translation cache in a directory, for Node (fs: node:fs): one file per key
export function nodeShaderCache(fs, dir) {
  fs.mkdirSync(dir, { recursive: true });
  return {
    get: (k) => { try { return fs.readFileSync(`${dir}/${k}.json`, 'utf8'); } catch { return undefined; } },
    set: (k, v) => { try { fs.writeFileSync(`${dir}/${k}.json`, v); } catch {} },
    record: (t) => { try { fs.appendFileSync(`${dir}/requests.jsonl`, t + '\n'); } catch {} },
    recordPipeline: (t) => { try { fs.appendFileSync(`${dir}/pipelines.jsonl`, t + '\n'); } catch {} },
    // what AirWgsl refused, to look at afterwards (the modules are the guest's: local only)
    keepRefused: (k, req, air) => { try { fs.mkdirSync(`${dir}/refused`, { recursive: true }); fs.writeFileSync(`${dir}/refused/${k}.json`, req); fs.writeFileSync(`${dir}/refused/${k}.air`, air); } catch {} },
    // the first piece of work of a kind a process could not have done, with its whole batch (local only)
    keepDrop: (name, json) => { try { fs.mkdirSync(`${dir}/drops`, { recursive: true }); fs.writeFileSync(`${dir}/drops/${name}.json`, json); } catch {} },
    recipes: () => { try { return fs.readFileSync(`${dir}/pipelines.jsonl`, 'utf8').split('\n'); } catch { return []; } },
  };
}
