// The guest's Metal on the page's GPU (?gpu=1): host/gpu.ts replays the
// command batches of the guest's XnuCpuMetal host backend
// (gpu/metal2webgpu/guest) on navigator.gpu in the kernel's Worker, AirWgsl
// (served at /gpu/airwgsl_js.wasm) translating the guest's metallibs to WGSL.
// The image is used in place (?direct=1: no OPFS copy), single-user,
// read-only; metalprobe (fill, clear, compute: each checked by the probe
// against its expected value) and metalbench (a textured quad, 30 frames,
// pixels compared with the Mac's own Metal) and metalscanout (frames rendered into IOSurfaces, swapped onto the
// display, shown on the page from the GPU texture: the canvas's pixels checked) run from /usr/local/bin.
//   XNU_GPU_IMG: an image staged by gpu/metal2webgpu/tools/stage-host-backend.sh
//     IMG work/bin/metalprobe work/bin/metalbench work/bin/metalscanout (default work/gfx.img; skipped without it)
//   XNU_BUILD (playwright.config.ts): a kernel with XNUWasmGPU (port/iokit-wasm)
// On the memory64 kernel (?w32=0). The 32-bit-memory kernel cannot open the GPU: the 64 MiB arena does not fit (16 MiB
// does with the default RAM, not with 2 GiB; 2026-11-30, not fixed).
import { test, expect, chromium } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkModule } from '../../gpu/metal2webgpu/airwgsl-js/source-id.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const IMG = process.env.XNU_GPU_IMG || path.join(ROOT, 'work/gfx.img');
const AW = path.join(ROOT, 'work/m2w/target-js/wasm32-unknown-unknown/release/airwgsl_js.wasm');
const PROMPT = /(?:root|I have no name!)# /g;

test('guest Metal on the page\'s WebGPU', async ({ baseURL }, testInfo) => {
  test.skip(!fs.existsSync(IMG), `no ${IMG} (gpu/metal2webgpu/tools/stage-host-backend.sh)`);
  test.skip(!fs.existsSync(AW), 'no AirWgsl wasm (docs/metal2webgpu.md)');
  checkModule(AW);
  test.setTimeout(10 * 60_000);
  // headless Chrome: WebGPU on the Mac's Metal (headless has no GPU process by default without these)
  const browser = await chromium.launch({ args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=metal', '--enable-gpu'] });
  const page = await browser.newPage({ baseURL });
  const lines = [];
  page.on('console', (m) => lines.push(`[page ${m.type()}] ${m.text()}`));
  const t0 = Date.now();
  try {
    await page.goto('./?w32=0&gpu=1&direct=1&XNU_DISK_RO=1&XNU_DRAM_MIB=2048&XNU_BOOTARGS=-s');
    expect(await page.evaluate(() => self.crossOriginIsolated)).toBe(true);
    const adapter = await page.evaluate(async () => {
      const a = await navigator.gpu?.requestAdapter();
      return a ? `${a.info?.vendor} ${a.info?.architecture} ${a.info?.description}` : null;
    });
    console.log(`WebGPU adapter: ${adapter}`);
    expect(adapter).not.toBeNull();
    await page.setInputFiles('#file', IMG);
    const prompts = () => page.evaluate(() => (window.xnu.output.match(/(?:root|I have no name!)# /g) || []).length);
    const wait = (n, ms) => page.waitForFunction((n) => (window.xnu.output.match(/(?:root|I have no name!)# /g) || []).length >= n
      || window.xnu.state !== 'running', n, { timeout: ms, polling: 200 });
    await wait(1, 5 * 60_000);
    const tPrompt = Date.now();
    const st = [];
    for (const c of ['/usr/local/bin/metalprobe', '/usr/local/bin/metalbench', '/usr/local/bin/metalscanout 30']) {
      const n = await prompts();
      await page.evaluate((c) => window.xnu.type(c + '\n'), c);
      await wait(n + 1, 4 * 60_000);
      st.push(await page.evaluate(() => window.xnu.gpuStats()));
    }
    // the host's side of metalbench's batches: replay (decode + encode + submit + readbacks) and the GPU wait
    const d = Object.fromEntries(Object.keys(st[1]).map((k) => [k, st[1][k] - st[0][k]]));
    console.log(`host GPU, metalbench: ${d.batches} batches, ${d.commands} commands, ${d.draws} draws, ${d.compiles} compiles; ` +
      `replay ${(d.ms / d.batches).toFixed(2)} ms/batch (of it waiting on the GPU ${(d.waitMs / d.batches).toFixed(2)}), ` +
      `up ${(d.upBytes / 1024).toFixed(0)} KiB, down ${(d.downBytes / 1024).toFixed(0)} KiB; totals ${JSON.stringify(st[1])}`);
    const x = await page.evaluate(() => ({ output: window.xnu.output, error: window.xnu.error, state: window.xnu.state }));
    fs.writeFileSync(testInfo.outputPath('gpu.log'), `${x.output}\n${x.error || ''}\n${lines.join('\n')}`);
    console.log(`prompt after ${((tPrompt - t0) / 1000).toFixed(1)} s, probes ${((Date.now() - tPrompt) / 1000).toFixed(1)} s`);
    for (const l of x.output.split(/\r?\n/)) if (/^(metalprobe|metalbench|metalscanout|\[gpu\])/.test(l)) console.log(l);
    expect(x.error).toBeNull();
    expect(x.output).toContain('[gpu] host GPU:');
    expect(x.output).toContain('device xnu-wasm host GPU (WebGPU)');
    expect(x.output).toContain('fill -> 0x01010101 (want 0x01010101)');
    expect(x.output).toMatch(/clear -> 0xffff80(?:00|01|ff) /);
    expect(x.output).toContain('compute a[5]=0x01010106 a[1000]=0x010104e9 (want');
    expect(x.output).toContain('metalprobe: done');
    // the same pixels as the Mac's own Metal (and the Node/Dawn run)
    expect(x.output).toContain('metalbench: pixels 0xff000000 0xff428075 0xff81e912');
    // metalscanout: frames rendered into IOSurfaces and swapped onto the display, shown by the Worker's WebGPU
    // on #gpuscreen straight from the texture; the picture as the page shows it (a screenshot, decoded in the page)
    expect(x.output).toContain('from the host GPU)');
    expect(x.output).toContain('metalscanout: frame 0 in memory: ff204080 ffff8000');
    expect(x.output).toContain('metalscanout: done');
    expect(await page.evaluate(() => window.xnu.gpuFrames)).toBeGreaterThan(0);
    const want = [...x.output.matchAll(/metalscanout: expect (\d+) (\d+) ([0-9a-f]{6})/g)].map((m) => [+m[1], +m[2], m[3]]);
    expect(x.output).toContain('metalscanout: cpu read after the GPU: ffff8000');
    expect(want.length).toBe(6);
    const canvasPixels = async (name, pts) => {
      const shot = await page.locator('#gpuscreen').screenshot({ path: testInfo.outputPath(name) });
      return page.evaluate(async ([b64, pts]) => {
        const bm = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: 'image/png' }));
        const c = new OffscreenCanvas(bm.width, bm.height), g = c.getContext('2d'); g.drawImage(bm, 0, 0);
        return pts.map(([px, py]) => {
          const d = g.getImageData(Math.round(px * bm.width / 1024), Math.round(py * bm.height / 768), 1, 1).data;
          return [d[0], d[1], d[2]].map((v) => v.toString(16).padStart(2, '0')).join('');
        });
      }, [shot.toString('base64'), pts]);
    };
    const got = await canvasPixels('gpuscreen.png', want);
    console.log(`canvas: ${want.map((w, i) => `(${w[0]},${w[1]}) ${got[i]} want ${w[2]}`).join(', ')}`);
    expect(got).toEqual(want.map((w) => w[2]));
    // the same frames in half-float (RGhA) surfaces: from the GPU texture too, the same picture
    const before = await prompts();
    await page.evaluate(() => window.xnu.type('/usr/local/bin/metalscanout 30 half\n'));
    await wait(before + 1, 4 * 60_000);
    const half = (await page.evaluate(() => window.xnu.output)).slice(x.output.length);
    expect(half).toContain('[gpu] display: scanout from the GPU (texture 1024x768 rgba16float)');
    expect(half).toContain('metalscanout: frame 0 in memory: ff204080 ffff8000');
    expect(half).toContain('metalscanout: cpu read after the GPU: ffff8000');
    expect(half).toContain('metalscanout: done');
    expect(half).not.toContain('[gpu] WebGPU error');
    const gotHalf = await canvasPixels('gpuscreen-half.png', want);
    console.log(`canvas, half float: ${want.map((w, i) => `(${w[0]},${w[1]}) ${gotHalf[i]} want ${w[2]}`).join(', ')}`);
    expect(gotHalf).toEqual(want.map((w) => w[2]));
    expect(x.output).not.toContain('[gpu] op ');
    expect(x.output).not.toContain('[gpu] WebGPU error');
    expect(x.output).not.toContain('[gpu] batch failed');
  } finally {
    await browser.close();
  }
});
