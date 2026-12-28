// What a boot dropped, done again: XNU_DROPS names a translation cache with drops/ and refused/ (host/gpu.ts keepDrop,
// keepRefused). They hold the guest's shaders, so they stay on this machine and the test skips without them.
//  - every refused request (the guest's own shaders) is translated and made a pipeline, on this host and with formats masked
//  - every dropped batch of commands is run with its objects made again from their descriptions (contents are not saved): the
//    commands, targets, textures and samplers are the guest's, the shaders are robust.metal's (smp3 and solid)
//   XNU_DROPS=DIR node --test tests/gpu/drop.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FORMATS, resolveFormat } from '../../host/formats.ts';
import { airwgsl, host, metallib, root, str, u64, f64, done } from './harness.ts';

const dir = process.env.XNU_DROPS, list = (d, x) => { try { return fs.readdirSync(path.join(dir, d)).filter((f) => f.endsWith(x)).map((f) => path.join(dir, d, f)); } catch { return []; } };
const MASKS = ['', 'texture-formats-tier1,texture-formats-tier2', 'float32-filterable,float32-blendable', 'texture-formats-tier1,texture-formats-tier2,float32-filterable,float32-blendable'];
const skip = dir ? false : 'XNU_DROPS is not set';

test('refused requests are translated and make pipelines', { skip }, async (t) => {
  let unlinked = 0; t.after(() => { if (unlinked) t.diagnostic(`${unlinked} without their linked functions: not checked`); });
  const reqs = list('refused', '.json'); assert.ok(reqs.length || list('drops', '.json').length, 'nothing saved'); if (!reqs.length) return t.diagnostic('nothing was refused');
  const { instance: { exports: aw } } = await WebAssembly.instantiate(airwgsl(), {}) as any;
  const call = (fn, ...bufs) => {
    const ps = bufs.map((b) => { const p = aw.m2w_alloc(b.length); new Uint8Array(aw.memory.buffer, p, b.length).set(b); return [p, b.length]; });
    aw[fn](...ps.flat());
    return JSON.parse(new TextDecoder().decode(new Uint8Array(aw.memory.buffer, aw.m2w_result_ptr(), aw.m2w_result_len())));
  };
  for (const without of MASKS) {
    const H = await host({ env: { XNU_GPU_WITHOUT: without } }), d = H.g.device;
    for (const f of reqs) {
      const req = JSON.parse(fs.readFileSync(f) as any); req.features = [...d.features].sort(); if (H.g.math) { req.math = H.g.math; req.fast_math = true; }
      const r = call('m2w_compile', Buffer.from(JSON.stringify(req)), fs.readFileSync(f.replace(/json$/, 'air')));
      // (a request saved before linked functions were sent does not say what it links: gate.test.ts, not here)
      if (/foreign-callee/.test(r.refusal ?? '') && !req.modules.some((m) => m.link)) { unlinked++; continue; }
      if (without && /HostUnsupported/.test(r.refusal ?? '')) continue;   // a masked host may say so (storage formats)
      assert.ok(r.ok, `${without || 'this host'}: ${req.modules.at(-1).function}: ${r.refusal ?? r.error}`);
      const groups = []; for (const x of r.layout) groups[x.group] = x;
      const bgls = Array.from(groups, (x) => d.createBindGroupLayout({ entries: (x?.entries ?? []).map((e) => { const R = e.resource, b: any = { binding: e.binding, visibility: e.visibility };
        if (R.kind === 'buffer') b.buffer = { type: R.type }; else if (R.kind === 'sampler') b.sampler = { type: R.type }; else if (R.kind === 'texture') b.texture = { sampleType: R.sample_type, viewDimension: R.view_dimension, multisampled: R.multisampled }; else b.storageTexture = { access: R.access, format: R.format, viewDimension: R.view_dimension }; return b; }) }));
      const m = Object.fromEntries(r.wgsl.map((w) => [w.stage, { module: d.createShaderModule({ code: w.source }), entryPoint: w.entry_point }]));
      if (req.kind === 'compute') { await d.createComputePipelineAsync({ layout: d.createPipelineLayout({ bindGroupLayouts: bgls }), compute: m.compute }); continue; }
      const buffers = (r.vertex_buffers ?? []);
      await d.createRenderPipelineAsync({ layout: d.createPipelineLayout({ bindGroupLayouts: bgls }), vertex: { ...m.vertex, ...(buffers.length ? { buffers } : {}) }, fragment: { ...m.fragment, targets: req.colors.map((c) => (c.pixel_format ? { format: resolveFormat(c.pixel_format, new Set(d.features)).webgpu } : null)) } });
    }
  }
});

for (const file of list('drops', '.json')) test(`a dropped batch: ${path.basename(file)}`, { skip }, async () => {
  const drop = JSON.parse(fs.readFileSync(file) as any), raw = Buffer.from(drop.batch, 'base64'), cmds = [];
  for (let p = 0; p + 8 <= raw.length;) { const n = raw.readUInt32LE(p + 4); cmds.push([raw.readUInt32LE(p), raw.subarray(p + 8, p + n)]); p += n; }
  const n = (b, i) => Number(b.readBigUInt64LE(i * 8)), what = new Map<any, any>(drop.objects.map((o) => [o.id, o]));
  // per object, what the batch's use of it says
  const mips = new Map(), target = new Map(), plain = new Set(), textured = new Set(); let pass = null, bound = false, pipe = 0;   // pass: the formats of its targets
  const formatOf = (id) => { const m = /^(\d+)x(\d+) (\w+)/.exec(what.get(id)?.what ?? ''); return m && { w: +m[1], h: +m[2], f: Number(Object.keys(FORMATS).find((k) => FORMATS[k][0] === m[3])) }; };
  for (const [op, b] of cmds) {
    if (op === 20) {
      bound = false; pass = [];
      for (let i = 0; i < n(b, 0); i++) { const id = n(b, 1 + i * 9), l = n(b, 2 + i * 9); pass.push(id ? formatOf(id).f : 0); if (id) mips.set(id, Math.max(mips.get(id) ?? 1, l + 1)); }
    }
    if (op === 21) { pipe = n(b, 0); target.set(pipe, pass); }
    if (op === 24 && n(b, 0) === 1 && n(b, 1) === 3) bound = true;
    if (op === 28 || op === 29) (bound ? textured : plain).add(pipe);   // (with a texture at every draw of it: sampled)
  }
  for (const without of MASKS) {
    const H = await host({ env: { XNU_GPU_WITHOUT: without } }), P = H.process(), lib = metallib(path.join(root, 'tests/gpu/robust.metal')), L = 100000;
    const make = [[9, L, H.put(lib), lib.length, H.alloc(65536), 65536], [10, L + 1, L, str('vs'), 0], [10, L + 2, L, str('smp3'), 0], [10, L + 3, L, str('solid'), 0], [10, L + 4, L, str('nothing'), 0]];
    const own = drop.objects.every((o) => o.command);
    for (const o of drop.objects) if (own || o.made !== drop.seq) {   // (the batch makes the others itself)
      if (o.command) {   // as the process made it, over memory of ours and with our shaders
        const c = Buffer.from(o.command, 'base64'), op = c.readUInt32LE(0), body = Buffer.from(c.subarray(8)), set = (i, v) => body.writeBigUInt64LE(BigInt(v), i * 8);
        if (op === 1) { const at = H.alloc(n(body, 1) + 4); for (let i = 0; i + 1 < n(body, 1); i += 2) H.dv.setUint16(at + i, (i / 2) % 3, true); set(2, at); }
        else if (op === 3) { if (n(body, 10)) set(10, H.alloc(n(body, 11) * n(body, 4) + 256)); }
        else if (op === 12) { set(1, L + 1); if (n(body, 2)) set(2, textured.has(o.id) && !plain.has(o.id) ? L + 2 : L + 3); for (let i = 1; i < 8; i++) set(4 + i * 9 + 8, 0); make.push([12, Buffer.concat([body.subarray(0, 79 * 8), u64(0), u64(0), u64(0)])]); continue; }   // (no vertex descriptor, nothing linked)
        else if (op === 11) { make.push([11, o.id, L + 4]); continue; }
        else if (op === 9 || op === 10 || op === 14) continue;
        make.push([op, body]); continue;
      }
      if (o.kind === 'buffer') { const size = parseInt(o.what.replace(/^\D+/, ''), 10), at = H.alloc(size); for (let i = 0; i < size / 2; i++) H.dv.setUint16(at + i * 2, i % 3, true); make.push([1, o.id, size, at]); }   // (indices of one triangle over the target)
      if (o.kind === 'sampler') make.push([8, o.id, 1, 1, 1, 0, 0, 0, 8, 0, u64(0), u64(0x447a0000), 1]);
      if (o.kind === 'texture') { const t = formatOf(o.id); make.push([3, o.id, 2, t.f, t.w, t.h, 1, Math.max(5, mips.get(o.id) ?? 1), 1, 1, 5, 0, 0]); }
      if (o.kind === 'render') { const t = target.get(o.id); if (t) make.push([12, o.id, L + 1, textured.has(o.id) && !plain.has(o.id) ? L + 2 : L + 3, t.length, ...Array.from({ length: 8 }, (_, i) => [t[i] ?? 0, 0, 0, 0, 1, 0, 1, 0, i || !t[i] ? 0 : 15]).flat(), 0, 0, 1, 0, 0]); }   // (the stand-ins write the first)
      if (o.kind === 'depthStencil') make.push([13, o.id, 7, 0]);
    }
    await P.run(...make); assert.deepEqual(P.problems(), [], 'the objects');
    const fill = drop.objects.filter((o) => o.kind === 'texture' && formatOf(o.id).f === 110).flatMap((o) => [0, 1, 2, 3, 4].map((l) => P.begin(o.id, 2, [0.5, 0.25, 0.75, 1], l)));   // (every level: the sampler is trilinear)
    await P.run(...fill.flatMap((b) => [b, [30]]));
    // what the batch did up to the drop; with the objects' own commands they are all there already
    const last = drop.at === undefined ? cmds.length : cmds.findIndex((_, i) => cmds.slice(0, i).reduce((a, [, b]) => a + 8 + b.length, 0) === drop.at) + 1;
    const todo = own ? cmds.slice(0, last).filter(([op]) => op > 14 && op !== 15) : cmds, open = todo.findLast(([op]) => op === 20 || op === 40 || op === 30 || op === 44)?.[0];
    if (own && open === 20) todo.push([30]); else if (own && open === 40) todo.push([44]);
    await P.run(...todo);
    const said = P.problems(); assert.deepEqual(said, [], without || 'this host');
    assert.deepEqual(H.drops(), {});
    // the draw that was dropped drew: its first target holds what its texture holds, sampled (or the stand-in's color)
    if (own && drop.kind !== 'shader') continue;
    const k = cmds.findIndex(([op], i) => (op === 28 || op === 29) && cmds.slice(0, i).reduce((a, [, b]) => a + 8 + b.length, 0) === drop.at);
    if (k < 0) continue; const before = cmds.slice(0, k), begin = before.findLast(([op]) => op === 20)[1], t = formatOf(n(begin, 1)), used = before.findLast(([op]) => op === 21)[1];
    const tex = before.findLast(([op, b]) => op === 24 && n(b, 0) === 1 && n(b, 1) === 3), filled = textured.has(n(used, 0)) && !plain.has(n(used, 0)) && tex && formatOf(n(tex[1], 2))?.f === 110;
    if (t.f !== 115 || (textured.has(n(used, 0)) && !plain.has(n(used, 0)) && !filled)) continue;   // what its texture held is not known
    const psoOf = drop.objects.find((o) => o.id === n(used, 0)); if (psoOf?.command && Buffer.from(psoOf.command, 'base64').readBigUInt64LE(8 + 5 * 8)) continue;   // blended over what was there
    const bpr = t.w * 8, at = H.alloc(bpr * t.h); await P.run([7, n(begin, 1), 0, 0, 0, t.w, t.h, 1, 0, 0, bpr, 0, at]);
    const half = (p) => { const v = H.dv.getUint16(p, true), e = v >> 10 & 31, m = v & 1023; return e ? 2 ** (e - 15) * (1 + m / 1024) : m * 2 ** -24; };
    const mid = at + (t.h >> 1) * bpr + (t.w >> 1) * 8, want = filled ? [0.5, 0.25, 0.75, 1] : [0.5, 0.5, 0.5, 0.5];
    assert.ok(want.every((x, i) => Math.abs(half(mid + i * 2) - x) < 1 / 500), `${[0, 1, 2, 3].map((i) => half(mid + i * 2))}`);
  }
});
done(test);
