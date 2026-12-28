// The guest's display in the page: the kernel paints a test pattern into the
// scanout at boot (port/iokit-wasm/XNUWasmDisplay.cpp fb_pattern: eight
// colour bars, BGRA), the Worker forwards frames as RGBA (web/worker.ts) and
// the page draws them on #screen. Checks the canvas size, that it is lit,
// and the channel order (bar 4 is red, bar 1 blue).
import { test, expect } from '@playwright/test';

test('framebuffer reaches the page canvas', async ({ page }) => {
  await page.goto('./?guest=hello_static&XNU_TIMEOUT=60');
  await page.waitForFunction(() => window.xnu.frames > 0 || window.xnu.state === 'error', null, { timeout: 120_000, polling: 100 });
  const x = await page.evaluate(() => ({ frames: window.xnu.frames, error: window.xnu.error, stats: window.xnu.screenStats() }));
  expect(x.error).toBeNull();
  expect(await page.locator('#screen').isVisible()).toBe(true);
  expect(x.stats.width).toBe(1024);
  expect(x.stats.height).toBe(768);
  expect(x.stats.lit).toBeGreaterThan(0.9);
  expect(x.stats.colors).toBeGreaterThanOrEqual(8);
  const px = await page.evaluate(() => {
    const c = (document.getElementById('screen') as HTMLCanvasElement).getContext('2d');
    const at = (bar) => Array.from(c.getImageData(Math.floor((bar + 0.5) * 1024 / 8), 5, 1, 1).data.slice(0, 3));
    return { bar1: at(1), bar4: at(4), bar7: at(7) };
  });
  expect(px.bar4).toEqual([0xc0, 0x20, 0x20]);   // R only
  expect(px.bar1).toEqual([0x20, 0x20, 0xc0]);   // B only
  expect(px.bar7).toEqual([0xc0, 0xc0, 0xc0]);
  await page.locator('#screen').screenshot({ path: test.info().outputPath('screen.png') });
});
