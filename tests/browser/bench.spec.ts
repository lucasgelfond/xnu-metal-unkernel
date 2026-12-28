// CPU benchmark guest (tests/darwin/bench_static.c, built on the Mac) in
// Chrome, with and without kwemu's JIT tier: per-kernel wall times from the
// timestamped console (XNU_TS=1), printed for the log (no thresholds).
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../darwin/mac-built');

for (const jit of ['1', '0']) {
  test(`bench_static, JIT ${jit === '1' ? 'on' : 'off'}`, async ({ page }, testInfo) => {
    test.skip(!fs.existsSync(path.join(MB, 'bench_static')), 'no bench_static');
    await page.goto(`./?XNU_TS=1&XNU_TIMEOUT=120&XNU_JIT=${jit}`);
    await page.setInputFiles('#file', path.join(MB, 'bench_static'));
    await page.waitForFunction(() => window.xnu.state !== 'running', null, { timeout: 180_000, polling: 250 });
    const out = await page.evaluate(() => window.xnu.output);
    fs.writeFileSync(testInfo.outputPath('bench.log'), out);
    const t: Record<string, number> = {};
    for (const m of out.matchAll(/\[(\d+) ms\] bench: (\w+)/g)) t[m[2]] = Number(m[1]);
    expect(t.done).toBeGreaterThan(0);
    console.log(`chrome bench (JIT ${jit === '1' ? 'on' : 'off'}): int ${t.mem - t.int} ms, mem ${t.call - t.mem} ms, call ${t.done - t.call} ms`);
  });
}
