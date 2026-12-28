// GUI input from the page: with the display (#screen) focused, keys, the
// pointer, buttons and the wheel become XNUWasmInput records (web/main.ts ->
// web/worker.ts -> host/kernel.ts input_events). Nothing in the guest of this test reads them,
// so the test reads the queue: macOS key codes, display coordinates, buttons.
import { test, expect } from '@playwright/test';

test('keyboard and pointer become input records', async ({ page }) => {
  await page.goto('./?guest=hello_static&XNU_TIMEOUT=60');
  await page.waitForFunction(() => window.xnu.frames > 0, null, { timeout: 120_000, polling: 100 });
  const box = await page.locator('#screen').boundingBox();
  // the display's centre and a corner, in display pixels (1024x768)
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down(); await page.mouse.up();
  await page.mouse.click(box.x + box.width / 4, box.y + box.height / 4, { button: 'right' });
  await page.keyboard.press('a');
  await page.keyboard.press('Shift+B');
  await page.keyboard.press('Enter');
  await page.mouse.wheel(0, 120);
  const ev = await page.evaluate(() => window.xnu.pendingEvents());
  const keys = ev.filter((e) => e[0] === 1 || e[0] === 2).map((e) => [e[0], e[1], e[2]]);
  expect(keys).toEqual([[1, 0, 0x00], [2, 0, 0x00], [1, 1, 0x38], [1, 1, 0x0b], [2, 1, 0x0b], [2, 0, 0x38], [1, 0, 0x24], [2, 0, 0x24]]);
  const buttons = ev.filter((e) => e[0] === 4 || e[0] === 5).map((e) => [e[0], e[2]]);
  expect(buttons).toEqual([[4, 0], [5, 0], [4, 1], [5, 1]]);
  const moves = ev.filter((e) => e[0] === 3);
  expect(moves.some((e) => Math.abs(e[3] - 512) <= 2 && Math.abs(e[4] - 384) <= 2)).toBe(true);
  expect(moves.some((e) => Math.abs(e[3] - 256) <= 2 && Math.abs(e[4] - 192) <= 2)).toBe(true);
  const wheel = ev.filter((e) => e[0] === 6);
  expect(wheel.length).toBe(1);
  expect(wheel[0][4]).toBeGreaterThan(0);
});
