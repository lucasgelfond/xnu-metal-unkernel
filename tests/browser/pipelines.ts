// What the host GPU's pipelines cost in Chromium: a pack (gpu/metal2webgpu/scan/pretranslate.ts) warmed up as the page
// does it, and single translations (files of a translation cache) compiled one by one.
//   node tests/browser/pipelines.ts PACK.json [TRANSLATION.json...]
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
const [pack, ...one] = process.argv.slice(2), root = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const AW = process.env.XNU_AIRWGSL ?? path.join(root, 'work/m2w/target-js/wasm32-unknown-unknown/release/airwgsl_js.wasm');
const files = { '/pack': pack, '/aw': AW, '/host/gpu.ts': path.join(root, 'host/gpu.ts') };
one.forEach((f, i) => { files[`/one${i}`] = f; });
const srv = http.createServer((q, r) => { const f = files[q.url]; r.setHeader('content-type', q.url.endsWith('.mjs') ? 'text/javascript' : q.url === '/' ? 'text/html' : 'application/octet-stream'); if (f) fs.createReadStream(f).pipe(r); else r.end('<!doctype html><title>pipelines</title>'); }).listen(0, '127.0.0.1');
await new Promise((r) => srv.once('listening', r));
const browser = await chromium.launch({ args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=metal', '--enable-gpu'] });
const page = await browser.newPage();
page.on('console', (m) => console.log(m.text()));
await page.goto(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/`);
console.log(`Chromium ${browser.version()}`);
await page.evaluate(async (n) => {
  const { createGpu } = await import('/host/gpu.ts' as string);
  const packed = await (await fetch('/pack')).json(), awgl = new Uint8Array(await (await fetch('/aw')).arrayBuffer());
  const cache = { get: (k) => packed[k], set() {}, recipes: () => Object.keys(packed).filter((k) => k.startsWith('pipeline:')).map((k) => k.slice(9)) };
  let t0 = performance.now(), worst = 0, last = t0, run = true;
  const tick = () => { const t = performance.now(); worst = Math.max(worst, t - last); last = t; if (run) setTimeout(tick, 0); };
  const g = await createGpu({ gpu: navigator.gpu, memory: () => new ArrayBuffer(1 << 16), airwgsl: awgl, log: (s) => console.log(s), cache });
  const t1 = performance.now(); last = t1; tick(); await g.warmed; run = false;
  console.log(`warm-up: ${g.stats.warmed} pipelines in ${(performance.now() - t0).toFixed(0)} ms (create ${(t1 - t0).toFixed(0)}), slowest ${g.stats.pipelineMax.toFixed(0)} ms, longest gap in this thread ${worst.toFixed(0)} ms`);
  for (let i = 0; i < n; i++) {
    const r = await (await fetch(`/one${i}`)).json();
    const groups = []; for (const x of r.layout) groups[x.group] = x;
    const bgls = Array.from(groups, (x) => g.device.createBindGroupLayout({ entries: (x?.entries ?? []).map((e) => { const R = e.resource, b: Record<string, any> = { binding: e.binding, visibility: e.visibility };
      if (R.kind === 'buffer') b.buffer = { type: R.type }; else if (R.kind === 'sampler') b.sampler = { type: R.type }; else if (R.kind === 'texture') b.texture = { sampleType: R.sample_type, viewDimension: R.view_dimension, multisampled: R.multisampled }; else b.storageTexture = { access: R.access, format: R.format, viewDimension: R.view_dimension }; return b; }) }));
    t0 = performance.now(); last = t0; worst = 0; run = true; tick();
    const m = Object.fromEntries(r.wgsl.map((w) => [w.stage, { module: g.device.createShaderModule({ code: w.source }), entryPoint: w.entry_point }]));
    let err = ''; await g.device.createRenderPipelineAsync({ layout: g.device.createPipelineLayout({ bindGroupLayouts: bgls }), vertex: m.vertex, fragment: { ...m.fragment, targets: [{ format: 'rgba16float' }] } }).catch((e) => { err = e.message.slice(0, 200); });
    run = false; console.log(`translation ${i}: ${r.wgsl.reduce((a, w) => a + w.source.length, 0)} chars, ${(performance.now() - t0).toFixed(0)} ms, longest gap in this thread ${worst.toFixed(0)} ms ${err}`);
  }
}, one.length);
await browser.close(); srv.close();
