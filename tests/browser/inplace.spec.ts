// A raw macOS image used in place (?direct=1: reads from the picked file, writes stay in RAM, so the image is never
// changed): single-user boot, a few commands, then a probe built here and typed in as base64: surfref
// (tests/darwin/probes/surfref.c, IOSurface references) must give the same lines in the guest as on this Mac.
//   XNU_INPLACE_IMG: the image (default work/macos-cli.img; skipped without it, and off macOS)
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const IMG = process.env.XNU_INPLACE_IMG || path.join(ROOT, 'work/macos-cli.img');
const lines = (t) => t.replace(/\r/g, '').split('\n').filter((l) => /^surfref: (ok|NO) /.test(l));

function surfref() {   // the gzipped program, and what it prints on this Mac
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'xnu-surfref-')), exe = path.join(d, 'surfref');
  try {
    execFileSync('clang', ['-arch', 'arm64e', '-O1', '-o', exe, path.join(ROOT, 'tests/darwin/probes/surfref.c'),
      ...['IOKit', 'CoreFoundation', 'IOSurface', 'CoreVideo'].flatMap((f) => ['-framework', f])]);
    execFileSync('codesign', ['-s', '-', '-f', exe], { stdio: 'ignore' });
    return { b64: zlib.gzipSync(fs.readFileSync(exe), { level: 9 }).toString('base64'), mac: lines(execFileSync(exe, { encoding: 'latin1' })) };
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
}

test('macOS image in place; surfref as on the Mac', async ({ page }, testInfo) => {
  test.skip(process.platform !== 'darwin' || !fs.existsSync(IMG), `needs macOS and ${IMG}`);
  test.setTimeout(600_000);
  const probe = surfref(), errors = [];
  expect(probe.mac.length).toBeGreaterThan(0);
  page.on('pageerror', (e) => errors.push(e.message));
  const extra = (testInfo.project.use as any).xnuQuery ? `&${(testInfo.project.use as any).xnuQuery}` : '';
  await page.goto(`./?direct=1&XNU_BOOTARGS=-s&XNU_TIMEOUT=0${extra}`);
  await page.setInputFiles('#file', IMG);
  const output = () => page.evaluate(() => window.xnu.output.replace(/\r/g, ''));
  // the n-th prompt, or the run's end (which fails the test)
  const prompt = async (n, ms) => {
    await page.waitForFunction((n) => window.xnu.output.split('root# ').length > n || /^(error|done)$/.test(window.xnu.state), n, { timeout: ms, polling: 50 });
    expect(await page.evaluate(() => window.xnu.state)).toBe('running');
  };
  const run = async (c, ms = 60_000) => {
    const n = await page.evaluate(() => window.xnu.output.split('root# ').length - 1);
    await page.evaluate((c) => window.xnu.type(c + '\n'), c);
    await prompt(n + 1, ms);
  };
  try {
    await prompt(1, 180_000);
    for (const c of ['sw_vers', 'echo $((6*7))', 'mount -uw /', 'mkdir -p /private/tmp /usr/local/bin']) await run(c);
    for (let i = 0; i < probe.b64.length; i += 600) await run(`echo ${probe.b64.slice(i, i + 600)} >> /private/tmp/s.b64`);
    await run('base64 -D -i /private/tmp/s.b64 | gunzip > /usr/local/bin/surfref && chmod +x /usr/local/bin/surfref');
    await run('/usr/local/bin/surfref; echo surfref-rc=$?', 300_000);
  } finally { fs.writeFileSync(testInfo.outputPath('inplace.log'), `${await output().catch(() => 'page gone')}\n${errors.join('\n')}`); }
  const t = await output(), got = lines(t);
  console.log(`inplace [${testInfo.project.name}, ${await page.evaluate(() => window.xnu.compat?.plan?.build)}]: ${got.length} checks, ${got.filter((l) => l.includes(': NO')).length} NO`);
  expect(t).toMatch(/ProductName:\s+macOS/);
  expect(t).toContain('\n42\n');
  expect(got).toEqual(probe.mac);
  expect(t).toContain('\nsurfref-rc=0');
  expect(errors).toEqual([]);
});
