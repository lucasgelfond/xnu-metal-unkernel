// What the translation cache's keys hold of a host (host/gpu.ts hostFacts and the self-test of its arithmetic): the same in the page
// (Chromium) and under Node (Dawn) on one machine, so that a pack made here (gpu/metal2webgpu/scan/pretranslate.ts) serves the page.
import { test, expect, chromium } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hostFacts } from '../../host/gpu.ts';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..'), wasm = process.env.XNU_AIRWGSL ?? path.join(root, 'work/m2w/target-js/wasm32-unknown-unknown/release/airwgsl_js.wasm');
test('a pack made under Node has the page\'s keys', async ({ baseURL }) => {
  test.skip(!fs.existsSync(wasm) || !fs.existsSync(path.join(root, 'work/gpu-node/node_modules')), 'no translator or no webgpu package here');
  const node = JSON.parse(execFileSync(process.execPath, [path.join(root, 'gpu/metal2webgpu/scan/hostcaps.ts')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  const browser = await chromium.launch({ args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=metal', '--enable-gpu'] });
  try {
    const page = await browser.newPage({ baseURL }); await page.goto('./compat.html');
    await page.route('**/airwgsl-under-test', (r) => r.fulfill({ body: fs.readFileSync(wasm), contentType: 'application/wasm' }));
    const got = await page.evaluate(async () => {
      const { createGpu } = await import('/host/gpu.ts' as string), a = await navigator.gpu?.requestAdapter();
      if (!a) return null;
      const airwgsl = new Uint8Array(await (await fetch('/airwgsl-under-test')).arrayBuffer());
      const g = await createGpu({ gpu: navigator.gpu, memory: () => new ArrayBuffer(1 << 16), airwgsl });
      return { facts: g.facts, math: g.math, info: [a.info.vendor, a.info.architecture, a.info.subgroupMinSize, a.info.subgroupMaxSize] };
    });
    test.skip(!got, 'no WebGPU adapter in this browser');
    console.log(JSON.stringify(got));
    expect({ ...got.facts, math: got.math }).toEqual({ ...hostFacts(node), math: node.math });
  } finally { await browser.close(); }
});
