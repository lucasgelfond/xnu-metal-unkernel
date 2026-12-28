// The frame-rate counter (host/framerate.ts) in Chromium, without a boot: frames presented on a WebGPU canvas at the
// browser's own pace, two in one task, and the page's overlay (?fps=1, off by default).
import { test, expect, chromium } from '@playwright/test';

test('frames per second of what the canvas showed', async ({ baseURL }) => {
  const browser = await chromium.launch({ args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=metal', '--enable-gpu'] });
  try {
    const page = await browser.newPage({ baseURL });
    await page.goto('./compat.html');   // any page of the origin
    const r = await page.evaluate(async () => {
      const { createGpu } = await import('/host/gpu.ts' as string);
      if (!await navigator.gpu?.requestAdapter()) return { none: true };
      const mem = new ArrayBuffer(16 << 20), dv = new DataView(mem), A = 1 << 20, C = 2 << 20, S = 4 << 20, D = 8 << 20;
      dv.setUint32(A, 0x4757324d, true); dv.setUint32(A + 4, 1, true);
      const canvas = document.body.appendChild(document.createElement('canvas')); canvas.width = canvas.height = 64;
      const g = await createGpu({ gpu: navigator.gpu, memory: () => mem, canvas });
      g.submit(0n, BigInt(mem.byteLength), 0n, 1n);   // all of memory is the test's, as a surface is (host/gpu.ts memoryRange)
      let seq = 0n;
      const cmd = (op, ...f) => { dv.setUint32(C, op, true); dv.setUint32(C + 4, 8 + f.length * 8, true); f.forEach((x, i) => dv.setBigUint64(C + 8 + i * 8, BigInt(x), true)); g.submit(BigInt(C), BigInt(8 + f.length * 8), BigInt(A), ++seq); };
      const draw = () => cmd(6, 1, 0, 0, 0, 64, 64, 1, 0, 0, 256, 0, S), show = () => g.present(D, 64, 64, 256, 0x42475241);
      cmd(3, 1, 2, 80, 64, 64, 1, 1, 1, 1, 5, 0, 0); draw(); cmd(7, 1, 0, 0, 0, 64, 64, 1, 0, 0, 256, 0, D); await g.idle();
      let raf = 0; const t0 = performance.now();
      while (performance.now() - t0 < 1500) { await new Promise(requestAnimationFrame); raf++; draw(); show(); }
      const ms = performance.now() - t0, steady = g.frameRate();
      await new Promise(requestAnimationFrame);
      const before = g.frameRate().overwritten;
      draw(); show(); draw(); show();           // in one task: the browser takes the second only
      show();                                   // the same picture again
      return { raf, ms, steady, after: g.frameRate(), before };
    });
    test.skip(!!r.none, 'no WebGPU adapter');
    console.log(JSON.stringify(r));
    expect(Math.abs(r.steady.fps - r.raf / r.ms * 1000)).toBeLessThan(0.1 * r.steady.fps + 2);
    expect(r.steady.overwritten).toBe(0);
    expect(r.after.overwritten - r.before).toBe(1);
    expect(r.after.presents - r.after.drawn).toBe(1);
  } finally { await browser.close(); }
});

test('the overlay: off, and on with ?fps=1', async ({ page }) => {
  await page.goto('./');
  await page.waitForFunction(() => !!window.xnu);
  expect(await page.locator('#fps').count()).toBe(0);
  await page.goto('./?fps=1');
  await expect(page.locator('#fps')).toHaveText('no host GPU', { timeout: 5000 });
  await page.evaluate(() => window.xnu.showFps(false));
  expect(await page.locator('#fps').count()).toBe(0);
});
