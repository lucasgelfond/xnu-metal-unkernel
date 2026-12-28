// The host GPU's state (host/gpu.ts) as bytes, for a saved machine: every process's objects as a graph, and what WebGPU textures hold.
// Not a replay of the commands that made them (o.raw): those name objects the guest has freed since (a view's parent, a pipeline's
// functions) and library bytes that lay in an arena. Buffers have no contents of their own (guest memory has them: useBuffer); WebGPU
// objects that are caches (pipelines, samplers, filter copies, upload shadows) are made again at their next use.
//   saveGpu(ctx) -> { json, blobs: [Uint8Array] (the graph's), textures(): async generator of the rest, in order, read back as it goes } or
//   { refused: why }; loadGpu(ctx, { json, blob(i) }) on a new device
// ctx: gpu.ts's own maps (gpu.ts stateContext). Both want nothing under way (g.idle()).
const CACHES = new Set(['gpu', 'filt', 'plain', 'comparing', 'variants', 'arguments', 'sh', 'raw']);
const align = (n, a) => Math.ceil(n / a) * a;

// what of a texture is copied: { aspect, level, w, h (in texels, whole blocks), layers, row, rows }
function parts(t) {
  const F = t.F, g = t.gpu, [bw, bh] = F.block, out = [];
  const aspects = /stencil8$/.test(g.format) && g.format !== 'stencil8' ? ['depth-only', 'stencil-only'] : ['all'];
  for (const aspect of aspects) {
    const texel = aspect === 'stencil-only' || g.format === 'stencil8' ? 1 : aspect === 'depth-only' || g.format === 'depth32float' ? 4 : F.hostBytes;
    for (let level = 0; level < g.mipLevelCount; level++) {
      const w = align(Math.max(1, g.width >> level), bw), h = align(Math.max(1, g.height >> level), bh), layers = g.dimension === '3d' ? Math.max(1, g.depthOrArrayLayers >> level) : g.depthOrArrayLayers;
      const rows = h / bh, row = align((w / bw) * texel, 256);
      out.push({ aspect, level, w, h, layers, row, rows, tight: (w / bw) * texel });
    }
  }
  return out;
}
// textures WebGPU cannot read back or cannot write again
const cannot = (t) => (t.gpu.sampleCount > 1 ? 'multisampled' : /^depth24plus/.test(t.gpu.format) ? t.gpu.format : null);
const written = (t) => t.ver > 0 || t.drawn || !!t.backing;   // else still the zeros it was made with

// every object reachable, textures first made: what a desktop holds (sizes), without reading anything back
export function gpuCensus(ctx) {
  const c = { processes: ctx.arenas.size, kinds: {}, textures: 0, textureBytes: 0, backed: 0, backedBytes: 0, unwritten: 0, unwrittenBytes: 0, cannot: {}, libraryBytes: 0, biggest: [] };
  const seen = new Set();
  const visit = (o) => {
    if (!o || seen.has(o)) return;
    seen.add(o); c.kinds[o.kind] = (c.kinds[o.kind] ?? 0) + 1;
    if (o.kind === 'view') visit(o.parent);
    if (o.castOf) visit(o.castOf.base);
    if (o.kind !== 'texture' || !o.gpu || o.refused) return;
    const n = parts(o).reduce((a, p) => a + p.tight * p.rows * p.layers, 0) * o.gpu.sampleCount, why = cannot(o);
    c.textures++;
    if (!written(o)) { c.unwritten++; c.unwrittenBytes += n; return; }
    if (why) { const x = (c.cannot[why] ??= { n: 0, bytes: 0 }); x.n++; x.bytes += n; return; }
    c.textureBytes += n; c.biggest.push([n, o.what]);
    if (o.backing) { c.backed++; c.backedBytes += n; }
  };
  for (const st of ctx.arenas.values()) for (const o of [...st.objects.values(), ...st.retired.values()]) visit(o);
  for (const L of ctx.libraries.values()) c.libraryBytes += L.bytes.length;
  c.biggest = c.biggest.sort((a, b) => b[0] - a[0]).slice(0, 12).map(([n, w]) => `${w} ${(n / 2 ** 20).toFixed(1)} MiB`);
  return c;
}

// ---- the graph: plain objects, arrays, Maps, Sets, typed arrays, numbers, strings, BigInts, by identity. Anything else is an error: a field
// added to gpu.ts that cannot be saved stops the save, not the resumed machine
function encode(root, formatValue) {
  const nodes = [], ids = new Map(), blobs = [], blobIds = new Map();
  const val = (v, at) => {
    if (v === null || typeof v === 'boolean' || typeof v === 'string') return v;
    if (typeof v === 'number') return Number.isFinite(v) && !Object.is(v, -0) ? v : { n: String(Object.is(v, -0) ? '-0' : v) };
    if (v === undefined) return { u: 1 };
    if (typeof v === 'bigint') return { b: String(v) };
    if (typeof v !== 'object') throw new Error(`${at}: a ${typeof v}`);
    if (ids.has(v)) return { r: ids.get(v) };
    const id = nodes.length; nodes.push(null); ids.set(v, id);
    const F = formatValue(v);
    if (F !== null) nodes[id] = { F };
    else if (ArrayBuffer.isView(v)) {
      let b = blobIds.get(v.buffer);
      if (b === undefined || v.byteLength !== v.buffer.byteLength) { b = blobs.length; blobs.push(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)); if (v.byteLength === v.buffer.byteLength) blobIds.set(v.buffer, b); }
      nodes[id] = { t: v.constructor.name, d: b };
    } else if (Array.isArray(v)) nodes[id] = { a: Array.from(v, (x, i) => val(x, `${at}[${i}]`)) };
    else if (v instanceof Map) nodes[id] = { m: [...v].map(([k, x]) => [val(k, at), val(x, `${at}.${String(k)}`)]) };
    else if (v instanceof Set) nodes[id] = { s: [...v].map((x) => val(x, at)) };
    else if (Object.getPrototypeOf(v) === Object.prototype) nodes[id] = { o: Object.entries(v).filter(([k]) => !(v.kind && CACHES.has(k)) && !(v.kind === 'buffer' && (k === 'shadow' || k === 'suspect'))).map(([k, x]) => [k, val(x, `${at}.${k}`)]), g: v.kind && v.gpu ? 1 : 0 };
    else throw new Error(`${at}: a ${v.constructor?.name}`);
    return { r: id };
  };
  const top = val(root, 'gpu');
  return { json: { top, nodes }, blobs, ids };
}
function decode({ top, nodes }, blobs, formatOf) {
  const T = { Uint8Array, Uint16Array, Uint32Array, Int8Array, Int16Array, Int32Array, Float32Array, Float64Array, DataView };
  const made = nodes.map((n) => ('F' in n ? formatOf(n.F) : n.t ? (() => { const b = blobs[n.d], buf = b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b.buffer : (blobs[n.d] = b.slice()).buffer; return new T[n.t](buf); })() : n.a ? [] : n.m ? new Map() : n.s ? new Set() : {}));
  const val = (v) => (v === null || typeof v !== 'object' ? v : 'r' in v ? made[v.r] : 'n' in v ? Number(v.n) : 'b' in v ? BigInt(v.b) : undefined);
  nodes.forEach((n, i) => {
    const x = made[i];
    if (n.a) for (const e of n.a) x.push(val(e));
    else if (n.m) for (const [k, e] of n.m) x.set(val(k), val(e));
    else if (n.s) for (const e of n.s) x.add(val(e));
    else if (n.o) for (const [k, e] of n.o) x[k] = val(e);
  });
  return { top: val(top), made };
}

const MAP_MAX = 64 << 20;
async function* readBack(device, jobs) {   // jobs: { t, p }, in order: yields each part's bytes (tight rows); several copies to a mapped buffer
  const GU = globalThis.GPUBufferUsage;
  device.pushErrorScope('validation');
  for (let i = 0; i < jobs.length;) {
    const group = []; let size = 0;
    while (i < jobs.length && (!group.length || size + jobs[i].p.row * jobs[i].p.rows * jobs[i].p.layers <= MAP_MAX)) { const j = jobs[i++]; j.at = size; size += align(j.p.row * j.p.rows * j.p.layers, 256); group.push(j); }
    const sb = device.createBuffer({ size, usage: GU.COPY_DST | GU.MAP_READ }), e = device.createCommandEncoder();
    for (const { t, p, at } of group) e.copyTextureToBuffer({ texture: t.gpu, mipLevel: p.level, aspect: p.aspect }, { buffer: sb, offset: at, bytesPerRow: p.row, rowsPerImage: p.rows }, [p.w, p.h, p.layers]);
    device.queue.submit([e.finish()]);
    await sb.mapAsync(globalThis.GPUMapMode.READ);
    const src = new Uint8Array(sb.getMappedRange());
    for (const { p, at } of group) {
      const n = p.rows * p.layers, data = new Uint8Array(p.tight * n);
      for (let r = 0; r < n; r++) data.set(src.subarray(at + r * p.row, at + r * p.row + p.tight), r * p.tight);
      yield data;
    }
    sb.unmap(); sb.destroy();
  }
  const err = await device.popErrorScope();
  if (err) throw new Error(`reading textures back: ${err.message.split('\n')[0]}`);
}

export async function saveGpu(ctx) {
  const t0 = performance.now();
  if (ctx.busy()) return { refused: 'GPU work is under way' };
  for (const st of ctx.arenas.values()) if (st.later.length || st.aside) return { refused: `${st.who}: batches wait` };
  const formats = ctx.formats();
  let g;
  try {
    g = encode({ arenas: ctx.arenas, ranges: ctx.ranges, libraries: ctx.libraries, ended: ctx.ended, mirrorSeq: ctx.mirrorSeq, latest: ctx.latest }, (v) => formats.get(v) ?? null);
  } catch (e) { return { refused: `gpu state: ${e.message}` }; }
  const textures = [], jobs = [], lost = [];
  for (const [o, id] of g.ids) {
    if (!(o.kind === 'texture' && o.gpu && 'F' in o)) continue;
    const d = { id, refused: !!o.refused, size: [o.gpu.width, o.gpu.height, o.gpu.depthOrArrayLayers], format: o.gpu.format, mipLevelCount: o.gpu.mipLevelCount, sampleCount: o.gpu.sampleCount, dimension: o.gpu.dimension, usage: o.gpu.usage, viewFormats: o.viewFormats ?? [], parts: [] };
    textures.push(d);
    if (o.refused || !written(o)) continue;
    if (cannot(o)) { lost.push(`${o.what} (${cannot(o)})`); continue; }
    for (const p of parts(o)) { jobs.push({ t: o, p }); d.parts.push({ aspect: p.aspect, level: p.level, w: p.w, h: p.h, layers: p.layers, rows: p.rows, tight: p.tight, d: g.blobs.length + jobs.length - 1 }); }
  }
  if (lost.length) return { refused: `${lost.length} textures cannot be read back: ${lost.slice(0, 4).join(', ')}` };
  return { json: JSON.stringify({ graph: g.json, graphBlobs: g.blobs.length, textures, facts: ctx.facts }), blobs: g.blobs, textures: () => readBack(ctx.device, jobs),
    textureBytes: jobs.reduce((a, { p }) => a + p.tight * p.rows * p.layers, 0), textureCount: textures.length, ms: performance.now() - t0 };
}

// depth32float takes no copy: each level and layer is drawn, its depth from a buffer
const DEPTH = `struct P { w: u32, at: u32 }
@group(0) @binding(0) var<storage, read> d: array<f32>;
@group(0) @binding(1) var<uniform> p: P;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> { return vec4<f32>(f32(i & 1u) * 4.0 - 1.0, f32(i >> 1u) * 4.0 - 1.0, 0.0, 1.0); }
@fragment fn fs(@builtin(position) q: vec4<f32>) -> @builtin(frag_depth) f32 { return d[p.at + u32(q.y) * p.w + u32(q.x)]; }`;

export async function loadGpu(ctx, { json, blob }) {
  const t0 = performance.now(), { graph, graphBlobs, textures, facts } = JSON.parse(json), { device } = ctx, q = device.queue, GU = globalThis.GPUBufferUsage;
  if (JSON.stringify(facts) !== JSON.stringify(ctx.facts)) throw new Error('another GPU (features or limits)');
  if (ctx.arenas.size) throw new Error('this GPU is in use');
  const { top, made } = decode(graph, Array.from({ length: graphBlobs }, (_, i) => blob(i)), ctx.formatOf);
  device.pushErrorScope('validation');
  let depthPipes = null;
  const gone = [];
  for (const d of textures) {
    const t = made[d.id];
    if (d.refused) continue;
    const { size, format, mipLevelCount, sampleCount, dimension, usage, viewFormats } = d;
    t.gpu = device.createTexture({ size, format, mipLevelCount, sampleCount, dimension, usage, viewFormats });
    for (const p of d.parts) {
      const data = blob(p.d);
      if (!/^depth32float/.test(format) || p.aspect === 'stencil-only') {
        q.writeTexture({ texture: t.gpu, mipLevel: p.level, aspect: p.aspect }, data, { bytesPerRow: p.tight, rowsPerImage: p.rows }, [p.w, p.h, p.layers]);
        continue;
      }
      depthPipes ??= {};
      const stencil = format !== 'depth32float', pipe = (depthPipes[format] ??= (() => { const module = device.createShaderModule({ code: DEPTH }); return device.createRenderPipeline({ layout: 'auto', vertex: { module, entryPoint: 'vs' }, fragment: { module, entryPoint: 'fs', targets: [] }, depthStencil: { format, depthWriteEnabled: true, depthCompare: 'always' } }); })());
      const sb = device.createBuffer({ size: data.length, usage: GU.STORAGE | GU.COPY_DST }); q.writeBuffer(sb, 0, data); gone.push(sb);
      for (let l = 0; l < p.layers; l++) {
        const ub = device.createBuffer({ size: 8, usage: GU.UNIFORM | GU.COPY_DST }); q.writeBuffer(ub, 0, new Uint32Array([p.w, l * p.w * p.h])); gone.push(ub);
        const e = device.createCommandEncoder(), pass = e.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: t.gpu.createView({ baseMipLevel: p.level, mipLevelCount: 1, baseArrayLayer: l, arrayLayerCount: 1, dimension: '2d' }),
          depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 1, ...(stencil ? { stencilLoadOp: 'load', stencilStoreOp: 'store' } : {}) } });
        pass.setPipeline(pipe); pass.setBindGroup(0, device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: sb } }, { binding: 1, resource: { buffer: ub } }] })); pass.draw(3); pass.end();
        q.submit([e.finish()]);
      }
    }
  }
  const BU = GU.STORAGE | GU.UNIFORM | GU.VERTEX | GU.INDEX | GU.COPY_SRC | GU.COPY_DST | GU.INDIRECT;   // as BUFFER_NEW
  made.forEach((o, i) => {
    if (!o || !graph.nodes[i].o) return;
    if (o.kind === 'buffer' && graph.nodes[i].g) { o.gpu = device.createBuffer({ size: o.size4, usage: BU }); }   // zeros, as the shadow it starts with (neither is kept): all of it comes from guest memory at its next use
    if (o.kind === 'render' || o.kind === 'compute') o.variants = new Map();
  });
  for (const [k, v] of top.ranges) ctx.ranges.set(k, v);
  for (const [k, v] of top.libraries) ctx.libraries.set(k, v);
  for (const [k, v] of top.arenas) ctx.arenas.set(k, v);
  ctx.ended.push(...top.ended); ctx.mirrorSeq = top.mirrorSeq; ctx.latest = top.latest;
  await q.onSubmittedWorkDone();
  for (const b of gone) b.destroy();
  const err = await device.popErrorScope();
  if (err) throw new Error(`making it again: ${err.message.split('\n')[0]}`);
  return { ms: performance.now() - t0 };
}
