// Pre-translation (make-disk time, on the user's Mac): AirWgsl over the shader requests a reference run recorded
// (requests.jsonl: function names, constants, bindings, formats; no Apple bytes), each rebuilt from THIS Mac's system
// metallibs, into the host GPU's translation cache under the key host/gpu.ts computes at run time. Functions whose
// library is not found are skipped; a different macOS build gives different AIR, so different keys, all consistent.
//   node gpu/metal2webgpu/scan/pretranslate.ts REQUESTS.jsonl CACHE_DIR [PACK.json]
//   node gpu/metal2webgpu/scan/pretranslate.ts --check REQUESTS.jsonl CACHE_DIR
//     translates nothing: how many of a boot's requests the directory (a pack's) would have served, and why not the others
//   (XNU_AIRWGSL: the wasm; XNU_HOSTCAPS: a file of hostcaps.ts, default this host's WebGPU device asked now: the key holds what the
//   translator reads of it (hostFacts in host/gpu.ts); XNU_METALLIBS: a list file, default the GUI's)
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hash64, hostFacts, translationKey, nodeShaderCache, renderState, sortBindings } from '../../../host/gpu.ts';
import { checkModule } from '../airwgsl-js/source-id.ts';

const check = process.argv[2] === '--check', [reqFile, dir, pack] = process.argv.slice(check ? 3 : 2);
const R = new URL('../../../', import.meta.url).pathname;
const awBytes = checkModule(process.env.XNU_AIRWGSL ?? `${R}work/m2w/target-js/wasm32-unknown-unknown/release/airwgsl_js.wasm`);
const caps = JSON.parse(process.env.XNU_HOSTCAPS ? fs.readFileSync(process.env.XNU_HOSTCAPS, 'utf8') : execFileSync(process.execPath, [fileURLToPath(new URL('hostcaps.ts', import.meta.url))], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
const libs = process.env.XNU_METALLIBS ? fs.readFileSync(process.env.XNU_METALLIBS, 'utf8').split('\n').filter(Boolean) : [
  '/System/Library/Frameworks/QuartzCore.framework/Versions/A/Resources/default.metallib',
  '/System/Library/PrivateFrameworks/SkyLight.framework/Versions/A/Resources/SkyLightShaders.air64.metallib',
  '/System/Library/Frameworks/CoreImage.framework/Versions/A/Resources/default.metallib',
  '/System/Library/PrivateFrameworks/RenderBox.framework/Versions/A/Resources/default.metallib',
  '/System/Library/PrivateFrameworks/CoreDisplay.framework/Versions/A/Resources/default.metallib',
];
const { instance } = await WebAssembly.instantiate(awBytes, {});
const aw = instance.exports as any;
const awCall = (fn, ...bufs) => {
  const ptrs = bufs.map((u8) => { const p = aw.m2w_alloc(u8.length); new Uint8Array(aw.memory.buffer, Number(p), u8.length).set(u8); return [p, u8.length]; });
  aw[fn](...ptrs.flat());
  const out = JSON.parse(new TextDecoder().decode(new Uint8Array(aw.memory.buffer, aw.m2w_result_ptr(), aw.m2w_result_len())));
  for (const [p, n] of ptrs) aw.m2w_free(p, n);
  return out;
};
const awHash = hash64(awBytes);
// function name -> { bytes, off, len, type } over the libraries, first library wins
const where = new Map();
for (const path of libs) {
  let bytes; try { bytes = new Uint8Array(fs.readFileSync(path)); } catch { continue; }
  const r = awCall('m2w_metallib', bytes);
  if (!r.ok) continue;
  for (const f of r.functions) if (!where.has(f.name)) where.set(f.name, { bytes, off: f.off, len: f.len, type: f.type });
}
const cache = nodeShaderCache(fs, dir);
const packed = {}, whys = new Map(), names = check ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5).split('-')) : [];
const seen = new Set();
let n = 0, done = 0, refused = 0, missing = 0, hits = 0;
const t0 = performance.now();
for (const line of fs.readFileSync(reqFile, 'utf8').split('\n')) {
  if (!line.trim()) continue;
  const req = JSON.parse(line); sortBindings(req.bindings);   // (as the host asks; older lists are in the order of the calls)
  const same = JSON.stringify(req); if (seen.has(same)) continue; seen.add(same);
  // QuartzCore's generic function (2.4 MB of WGSL each): WindowServer is told not to use it (stage-host-backend.sh)
  if (!process.env.XNU_PACK_GENERIC && req.modules.some((m) => m.constants?.some((c) => c.name === 'fc_generic' && c.value[0]))) continue;
  n++;
  const fns = req.modules.map((m) => ({ ...m, at: where.get(m.function) }));
  if (fns.some((f) => !f.at)) { missing++; continue; }
  const parts = fns.map((f) => f.at.bytes.subarray(f.at.off, f.at.off + f.at.len));
  const blob = new Uint8Array(parts.reduce((a, b) => a + b.length, 0));
  let at = 0;
  // the module records exactly as host/gpu.ts moduleBlob builds them (the key hashes the JSON text)
  req.modules = fns.map((f, i) => { const m = { off: at, len: parts[i].length, function: f.function, function_type: f.at.type, constants: f.constants ?? [], ...(f.link !== undefined ? { link: f.link, stage: f.stage } : {}) }; blob.set(parts[i], at); at += parts[i].length; return m; });
  Object.assign(req, hostFacts(caps));
  if (caps.math) { req.math = caps.math; req.fast_math = true; }
  const reqBytes = new TextEncoder().encode(JSON.stringify(req));
  const key = translationKey(awHash, reqBytes, blob);
  let v = cache.get(key);
  if (check) {
    const served = v !== undefined, why = served ? 'served' : !names.length ? 'the directory is empty' : !names.some((k) => k[0] === awHash) ? 'made by another translator build' : !names.some((k) => k[0] === awHash && k[2] === key.split('-')[2])
      ? 'shader functions not in the pack' : 'same functions, another state (constants, formats, samplers or host caps)';
    whys.set(why, (whys.get(why) ?? 0) + 1); continue;
  }
  if (v) hits++;
  else { const r = awCall('m2w_compile', reqBytes, blob); v = JSON.stringify(r); cache.set(key, v); if (!r.ok) refused++; }
  if (pack) packed[key] = v;
  // the WebGPU pipeline the first draw will want, made ahead by the host (host/gpu.ts warm): the state QuartzCore and
  // SkyLight draw with (no depth test, no culling)
  if (req.kind === 'render' && !req.depth_format && !req.stencil_format && JSON.parse(v).ok) {
    const recipe = JSON.stringify({ key, state: renderState(req.colors, { prim: req.primitive_type, samples: req.sample_count, cull: 'none', front: 'cw', depth: null }) });
    cache.recordPipeline(recipe);
    if (pack) packed[`pipeline:${recipe}`] = '1';
  }
  done++;
}
if (check) { console.log(`${n} requests (as the host asks them now), ${missing} with functions not on this Mac`); for (const [w, c] of whys) console.log(`${String(c).padStart(5)} ${w}`); process.exit(0); }
if (pack) fs.writeFileSync(pack, JSON.stringify(packed));
console.log(`pretranslate: ${n} requests, ${done} translated (${hits} already cached, ${refused} refused), ${missing} with functions not on this Mac, ${((performance.now() - t0) / 1000).toFixed(1)} s`);
