// The guest shuts down and restarts itself (xnu_host.halt, host/kernel.ts GuestHalt): the page must end
// in state "done" with the result "guest shut down" / "guest restarted", no error.
//   XNU_HALT_IMG: a raw macOS image (default work/macos-cli.img), used in place (?direct=1, writes in RAM)
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const IMG = process.env.XNU_HALT_IMG || path.join(ROOT, 'work/macos-cli.img');
test.beforeEach(() => { test.skip(!fs.existsSync(IMG), `no ${IMG}`); test.setTimeout(240_000); });
for (const [cmd, want] of [['halt', 'guest shut down'], ['reboot', 'guest restarted']]) {
  test(`single-user ${cmd} ends the run cleanly`, async ({ page }, testInfo) => {
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const extra = (testInfo.project.use as any).xnuQuery ? `&${(testInfo.project.use as any).xnuQuery}` : '';
    await page.goto(`./?direct=1&XNU_DISK_RO=1&XNU_BOOTARGS=-s${extra}`);
    await page.setInputFiles('#file', IMG);
    await page.waitForFunction(() => /root# /.test(window.xnu.output) || window.xnu.state === 'error', null, { timeout: 120_000, polling: 250 });
    await page.evaluate((c) => window.xnu.type(`/sbin/${c}\n`), cmd);
    await page.waitForFunction(() => window.xnu.state === 'done' || window.xnu.state === 'error', null, { timeout: 90_000, polling: 250 });
    const x = await page.evaluate(() => ({ state: window.xnu.state, result: window.xnu.result, error: window.xnu.error, status: window.xnu.status, build: window.xnu.compat?.plan?.build }));
    console.log(`${cmd} [${testInfo.project.name}]: ${JSON.stringify(x)}`);
    expect(x.error).toBeNull();
    expect(x.state).toBe('done');
    expect(x.result).toBe(want);
    expect(x.status).toContain(want.replace(/^guest /, 'Guest '));
    expect(errors).toEqual([]);
  });
}
