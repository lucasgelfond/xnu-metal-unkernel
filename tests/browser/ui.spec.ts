// The page's own controls: choosing a file only selects it, the mode is set after, Boot starts it (the other specs
// use #file, a hook that boots at once).
import { test, expect } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const GUEST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../darwin/mac-built/hello_static');

test('choose, then set the mode, then boot', async ({ page }) => {
  await page.goto('./?XNU_TIMEOUT=60');
  await page.waitForFunction(() => window.xnu);
  await expect(page.getByRole('button', { name: 'Boot', exact: true })).toHaveCount(0);
  await page.locator('#pick').setInputFiles(GUEST);
  await expect(page.locator('.drop-title')).toContainText('hello_static');
  await page.waitForTimeout(1000);
  expect(await page.evaluate(() => window.xnu.state)).toBe('idle');
  await page.getByRole('radio', { name: /Full boot/ }).click();
  await expect(page.getByRole('radio', { name: /Full boot/ })).toBeChecked();
  await page.getByRole('radio', { name: /Shell/ }).click();
  await page.getByRole('button', { name: 'Boot', exact: true }).click();
  await page.waitForFunction(() => window.xnu.state === 'done' || window.xnu.state === 'error', null, { timeout: 120_000, polling: 200 });
  const x = await page.evaluate(() => ({ error: window.xnu.error, output: window.xnu.output }));
  expect(x.error).toBeNull();
  expect(x.output).toContain('hi');
});
