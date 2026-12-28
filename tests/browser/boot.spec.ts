// The boot cases of tests/guests/cases.json, run in the browser: the guest or
// disk image goes in through the page's file input (as a user's would), the
// kernel runs in the page's Worker, and the console transcript is checked
// like tests/guests/run.py does (expected lines in order, 0x... normalized,
// and a good ending). Transcripts and timings land in test-results/.
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MB = path.join(ROOT, 'tests/darwin/mac-built');
const CASES = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/guests/cases.json'), 'utf8'));
const norm = (l) => l.replace(/0x[0-9a-fA-F]+/g, '0xN').trimEnd();
const TIMEOUT = Number(process.env.XNU_TIMEOUT || 90);

const MAKERS = {
  file_root(file) {   // file_static as init, reading /test/hello.c (macOS: hdiutil -srcfolder)
    if (process.platform !== 'darwin') return false;
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'xnu-root-'));
    for (const s of ['sbin', 'test', 'dev']) fs.mkdirSync(path.join(d, s));
    fs.copyFileSync(path.join(MB, 'file_static'), path.join(d, 'sbin/launchd'));
    fs.copyFileSync(path.join(MB, 'hello.c'), path.join(d, 'test/hello.c'));
    execFileSync('hdiutil', ['create', '-quiet', '-size', '32m', '-fs', 'Case-sensitive HFS+', '-volname', 'xnuroot',
      '-srcfolder', d, '-format', 'UDRW', file + '.dmg']);
    fs.renameSync(file + '.dmg', file);
    fs.rmSync(d, { recursive: true, force: true });
  },
  empty_hfs(file) {
    if (process.platform === 'darwin') {
      fs.rmSync(file, { force: true });
      execFileSync('hdiutil', ['create', '-quiet', '-size', '64m', '-fs', 'HFS+', '-volname', 'testroot',
        '-layout', 'NONE', '-type', 'UDIF', file + '.dmg']);
      fs.renameSync(file + '.dmg', file);
    } else {
      fs.writeFileSync(file, '');
      fs.truncateSync(file, 64 << 20);
      try { execFileSync('mkfs.hfsplus', ['-s', '-v', 'testroot', file]); } catch { return false; }   // Windows: none
    }
  },
};

async function bootInPage(page, file, testInfo, name) {
  const lines = [];
  page.on('console', (m) => lines.push(`[page ${m.type()}] ${m.text()}`));
  page.on('pageerror', (e) => lines.push(`[page error] ${e.message}`));
  const extra = testInfo.project.use.xnuQuery ? `&${testInfo.project.use.xnuQuery}` : '';   // playwright.config.ts -w64 projects
  await page.goto(`./?XNU_TIMEOUT=${TIMEOUT}${extra}`);
  await page.setInputFiles('#file', file);
  await page.waitForFunction(() => window.xnu.state === 'done' || window.xnu.state === 'error', null,
    { timeout: (TIMEOUT + 60) * 1000, polling: 250 });
  const x = await page.evaluate(() => ({ ...window.xnu }));
  const log = x.output + (x.error ? `\n[worker error] ${x.error}\n` : '') + lines.join('\n');
  fs.writeFileSync(testInfo.outputPath(`${name}.log`), log);
  await testInfo.attach(`${name}.log`, { body: log, contentType: 'text/plain' });
  console.log(`${name} [${testInfo.project.name}, ${x.compat?.plan?.build}]: ${JSON.stringify(x.stats)}`);
  return x;
}

function check(x, want, end) {
  expect(x.error, 'worker error').toBeNull();
  const got = x.output.split('\n').map(norm);
  let i = 0;
  for (const l of got) if (i < want.length && l === want[i]) i++;
  expect(i < want.length ? `missing expected line ${i + 1}: ${want[i]}` : 'all expected lines').toBe('all expected lines');
  expect(end.test(x.output), `good ending (${end})`).toBe(true);
}

for (const [name, c] of Object.entries(CASES.ramdisk) as [string, any][]) {
  test(`ramdisk ${name}`, async ({ page }, testInfo) => {
    const want = (c.want || fs.readFileSync(path.join(MB, c.wantFile), 'utf8').split('\n')).filter((l) => l.trim()).map(norm);
    const x = await bootInPage(page, path.join(MB, name), testInfo, name);
    check(x, want, new RegExp(CASES.exitOk));
  });
}

for (const [name, c] of Object.entries(CASES.disk) as [string, any][]) {
  test(`disk ${name}`, async ({ page }, testInfo) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xnu-disk-'));
    const img = path.join(dir, `${name}.img`);
    test.skip(MAKERS[c.image](img) === false, `cannot make ${c.image} on ${process.platform}`);
    const x = await bootInPage(page, img, testInfo, name);
    fs.rmSync(dir, { recursive: true, force: true });
    check(x, c.want.map(norm), new RegExp(c.end));
  });
}
