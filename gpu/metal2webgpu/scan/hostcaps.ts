// The host GPU's WebGPU capabilities as AirWgsl's HostCaps (features, limits, WGSL language features), from Dawn
// under Node (the same device host/gpu.ts creates): the coverage scan translates against them.
//   node gpu/metal2webgpu/scan/hostcaps.ts [WEBGPU_PKG_DIR] > work/m2w/hostcaps.json
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { createGpu } from '../../../host/gpu.ts';
const pkg = process.argv[2] ?? new URL('../../../work/gpu-node/node_modules/', import.meta.url).pathname;
const { create, globals } = createRequire(pkg.replace(/\/?$/, '/'))('webgpu');
Object.assign(globalThis, globals);
const gpu = create([]);
const adapter = await gpu.requestAdapter();
// the device host/gpu.ts creates, and what its self-test says of this host's f32 arithmetic: the requests carry both
const aw = process.env.XNU_AIRWGSL ?? new URL('../../../work/m2w/target-js/wasm32-unknown-unknown/release/airwgsl_js.wasm', import.meta.url).pathname;
const g = await createGpu({ gpu, memory: () => new ArrayBuffer(1 << 16), airwgsl: fs.existsSync(aw) ? fs.readFileSync(aw) : null, env: process.env }), device = g.device, math = g.math;
const limits = {};
for (const k in adapter.limits) if (typeof adapter.limits[k] === 'number') limits[k] = adapter.limits[k];
const features = [...device.features].sort();
const wgsl = [...(gpu.wgslLanguageFeatures ?? [])].sort();
process.stdout.write(JSON.stringify({ features, limits, wgsl_language_features: wgsl, math, adapter: adapter.info?.description ?? '' }, null, 1) + '\n');
process.exit(0);
