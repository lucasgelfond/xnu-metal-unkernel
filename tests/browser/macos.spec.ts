// The real thing in the browser: a make-disk.sh image of this Mac's macOS
// (work/macos-cli.dmg; skipped without it) dropped into the page, inflated
// into OPFS, booted single-user; then commands typed into Apple's bash.
//   XNU_MACOS_DMG=path to use another image.
// The network test goes out through the dev server's Wisp proxy (?net=1,
// web/wisp-server.ts): DNS by dig through the host stack, curl over HTTPS
// from GitHub, and the downloaded program runs.
import { test, expect, chromium } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DMG = process.env.XNU_MACOS_DMG || path.join(ROOT, 'work/macos-cli.dmg');
// single-user bash: "localhost:/ root# " ("I have no name!# " on images without /etc/master.passwd)
const DEFAULT_PROMPT = /(?:root|I have no name!)# /;

// Boot the image in a persistent profile (the default, incognito-like
// context's storage quota is far below a disk image's size), run `cmds`,
// return the transcript.
async function macos(baseURL, testInfo, query, cmds, PROMPT: RegExp | string = DEFAULT_PROMPT) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'xnu-profile-'));
  const ctx = await chromium.launchPersistentContext(profile, { baseURL });
  const page = ctx.pages()[0] || await ctx.newPage();
  const lines = [];
  page.on('console', (m) => lines.push(`[page ${m.type()}] ${m.text()}`));
  const t0 = Date.now();
  const dump = async (why) => {
    const x = await page.evaluate(() => ({ output: window.xnu.output, error: window.xnu.error, status: document.getElementById('status').textContent }));
    fs.writeFileSync(testInfo.outputPath('macos.log'), `[${why}] ${x.status}\n${x.error || ''}\n${x.output}\n${lines.join('\n')}`);
    return x;
  };
  try {
    await page.goto('./' + query);
    expect(await page.evaluate(() => self.crossOriginIsolated)).toBe(true);
    await page.setInputFiles('#file', DMG);
    // count prompts (a string, or a RegExp passed as its source)
    const src = PROMPT instanceof RegExp ? PROMPT.source : PROMPT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const prompts = () => page.evaluate((p) => window.xnu.output.split(new RegExp(p)).length - 1, src);
    const waitPrompt = (n, ms) => page.waitForFunction(([p, n]) => window.xnu.output.split(new RegExp(p)).length - 1 >= n || window.xnu.state !== 'running',
      [src, n], { timeout: ms, polling: 200 });
    await waitPrompt(1, 15 * 60_000);
    const tPrompt = Date.now();
    for (const c of cmds) {
      const n = await prompts();
      await page.evaluate((c) => window.xnu.type(c + '\n'), c);
      await waitPrompt(n + 1, 180_000);
    }
    const x = await dump('done');
    if (await page.locator('#term').isVisible()) {   // xterm.js (web/package.json installed): a picture of the terminal
      const shot = testInfo.outputPath('terminal.png');
      await page.locator('#term').screenshot({ path: shot });
      await testInfo.attach('terminal', { path: shot, contentType: 'image/png' });
    }
    console.log(`${testInfo.title}: prompt after ${((tPrompt - t0) / 1000).toFixed(0)} s (import + boot), commands ${((Date.now() - tPrompt) / 1000).toFixed(1)} s`);
    return x;
  } catch (e) {
    await dump('failed').catch(() => {});
    throw e;
  } finally {
    await ctx.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

test.beforeEach(() => {
  test.skip(!fs.existsSync(DMG), `no ${DMG} (scripts/make-disk.sh)`);
  test.setTimeout(20 * 60_000);
});

test('macOS single-user shell', async ({ baseURL }, testInfo) => {
  const x = await macos(baseURL, testInfo, '?XNU_BOOTARGS=-s', ['uname -a', 'sw_vers', 'ls /usr/bin | wc -l', 'echo $((6*7))']);
  expect(x.error).toBeNull();
  expect(x.output).toContain('Darwin localhost 25.6.0');
  expect(x.output).toMatch(/ProductName:\s+macOS/);
  expect(x.output).toMatch(/\n42\r*\n/);
});

test('macOS network: download an app over HTTPS and run it', async ({ baseURL }, testInfo) => {
  const script = fs.readFileSync(path.join(ROOT, 'tests/macos/net-download.txt'), 'utf8').split('\n').filter(Boolean);
  // the last command again with jq's colours (the transcript check uses -M)
  const x = await macos(baseURL, testInfo, '?XNU_BOOTARGS=-s&net=1', [...script, "echo '{\"os\":\"macOS\",\"in\":\"a browser tab\"}' | /tmp/jq ."]);
  expect(x.error).toBeNull();
  expect(x.output).toContain('{"kernel":"xnu-wasm","answer":42}');
});

// What a visitor does: the bare page, pick the image, get a shell (single-user by default)
test('macOS from the bare page (no query)', async ({ baseURL }, testInfo) => {
  test.setTimeout(30 * 60_000);
  // an image from the current make-disk.sh boots multi-user (console shell "xnu-wasm# ")
  const x = await macos(baseURL, testInfo, '', ['uname -a', 'echo $((6*7))'], 'xnu-wasm# ');
  expect(x.error).toBeNull();
  expect(x.output).toContain('Darwin localhost 25.6.0');
  expect(x.output).not.toContain('panic(');
});

test('macOS multi-user: launchd, daemons, a console shell', async ({ baseURL }, testInfo) => {
  test.setTimeout(30 * 60_000);
  const x = await macos(baseURL, testInfo, '?multiuser=1&net=1', ['echo multi-user shell, parent $PPID', 'id'], 'xnu-wasm# ');
  expect(x.error).toBeNull();
  expect(x.output).toContain('multi-user shell, parent 1');
  expect(x.output).toContain('uid=0');
  expect(x.output).not.toContain('panic(');
});
