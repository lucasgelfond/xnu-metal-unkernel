// WebGPU only: a desktop boot (?gpu=1) without it stops before the kernel is downloaded and says what is missing;
// Shell and Full boot to a text console still work (web/compat.ts probeGpu, gpuBlocker; web/main.ts; compat.html).
// Simulated by code put in front of the page's Worker scripts (the Workers' navigator.gpu), except where it says real.
import { test, expect, chromium } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gpuBlocker, gpuLostNotice, desktopBoot } from '../../web/compat.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const GUEST = path.join(ROOT, 'tests/darwin/mac-built/hello_static');
const IMG = path.join(ROOT, 'work/macos-cli.img');
const GPU_ARGS = ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=metal', '--enable-gpu'];   // gpu.spec.ts

const set = (body) => `Object.defineProperty(self.navigator, 'gpu', { configurable: true, value: ${body} });\n`;
const device = (lost) => `{ lost: ${lost}, destroy() {}, features: new Set(), limits: {} }`;
const adapter = (extra) => `{ requestAdapter: async () => ({ info: { vendor: 'sim' }, features: new Set(), limits: {}, ${extra} }) }`;
const SIM = {
  'no API': [set('undefined'), 'this browser has no WebGPU'],
  'no adapter': [set('{ requestAdapter: async () => null }'), 'WebGPU found no graphics adapter here'],
  'software adapter': [set("{ requestAdapter: async () => ({ info: { vendor: 'google', isFallbackAdapter: true } }) }"), 'only a software adapter'],
  'adapter lost': [set(adapter(`requestDevice: async () => (${device("Promise.resolve({ reason: 'unknown', message: 'adapter gone' })")})`)), 'the graphics adapter was lost (adapter gone)'],
  'requestDevice fails': [set(adapter("requestDevice: async () => { throw new Error('no device today'); }")), 'requestDevice: no device today'],
};

// a page whose Worker `script` starts with `code`; every request for a kernel module is counted
async function open(browser, baseURL, sims = {}) {
  const ctx = await browser.newContext({ baseURL });
  for (const [script, code] of Object.entries(sims)) {
    await ctx.route((u) => u.pathname.endsWith('/' + script), async (route) => {
      const r = await route.fetch();
      await route.fulfill({ response: r, body: code + await r.text() });
    });
  }
  const kernels = [];
  ctx.on('request', (q) => { if (/\/build\/.*\.wasm/.test(q.url())) kernels.push(q.url()); });
  return { ctx, page: await ctx.newPage(), kernels };
}
async function run(page, query, file) {
  await page.goto('./?XNU_TIMEOUT=60&' + query);
  await page.waitForFunction(() => window.xnu);
  await page.setInputFiles('#file', file);
  await page.waitForFunction(() => window.xnu.state === 'done' || window.xnu.state === 'error', null, { timeout: 120_000, polling: 100 });
  return page.evaluate(() => ({ state: window.xnu.state, error: window.xnu.error, output: window.xnu.output, shown: document.getElementById('status').textContent }));
}
const withDisk = async (f) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xnu-gpu-')), img = path.join(dir, 'empty.img');
  try {
    execFileSync('hdiutil', ['create', '-quiet', '-size', '64m', '-fs', 'HFS+', '-volname', 'testroot', '-layout', 'NONE', '-type', 'UDIF', img + '.dmg']);
    fs.renameSync(img + '.dmg', img);
    return await f(img);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
};

test('messages', () => {
  expect(gpuBlocker({ state: 'ok' })).toBeNull();
  for (const r of [undefined, { error: 'probe timed out' }, { state: 'error', detail: 'x' }, { state: 'lost' }]) {
    const t = gpuBlocker(r);
    expect(t).toContain('No desktop: ');
    expect(t).toContain('chrome://gpu');
    expect(t).toContain('remove ?gpu=1');
  }
  expect(gpuBlocker({ error: 'probe timed out' })).toContain('(probe timed out)');
  expect(gpuLostNotice('gone')).toContain('lost (gone)');
  expect([desktopBoot(new URLSearchParams('gpu=1')), desktopBoot(new URLSearchParams('multiuser=1'))]).toEqual([true, false]);
});

for (const [name, [code, want]] of Object.entries(SIM)) {
  test(`${name}: the desktop stops before the download; Shell works`, async ({ browser, baseURL }) => {
    const { ctx, page, kernels } = await open(browser, baseURL, { 'compat-worker.ts': code, 'worker.ts': code });
    let x = await run(page, 'gpu=1', GUEST);
    expect(x.state).toBe('error');
    expect(x.error).toContain(want);
    expect(x.shown).toBe(x.error);                // the message itself is what the page shows
    expect(kernels).toEqual([]);
    x = await run(page, '', GUEST);               // the same browser, no desktop asked for
    expect(x.error).toBeNull();
    expect(x.output).toContain('hi');
    expect(kernels.length).toBeGreaterThan(0);    // (so the count above sees the Worker's downloads)
    await page.goto('./compat.html');
    await page.waitForFunction(() => window.compatResult);
    const body = await page.locator('main').innerText();
    expect(body).toContain(want);
    expect(body).toContain('but no desktop');
    await ctx.close();
  });
}

test('no adapter: Full boot to a text console works', async ({ browser, baseURL }) => {
  test.skip(process.platform !== 'darwin', 'makes its disk with hdiutil');
  await withDisk(async (img) => {
    const code = SIM['no adapter'][0];
    const { ctx, page, kernels } = await open(browser, baseURL, { 'compat-worker.ts': code, 'worker.ts': code });
    const x = await run(page, 'multiuser=1', img);
    expect(x.error).toBeNull();
    expect(x.output).toContain('hfs: mounted testroot');
    expect(kernels.length).toBeGreaterThan(0);
    await ctx.close();
  });
});

test('real: this headless Chromium without WebGPU flags', async ({ browser, baseURL }) => {
  const { ctx, page, kernels } = await open(browser, baseURL);
  const x = await run(page, 'gpu=1', GUEST);
  const r = await page.evaluate(() => window.xnu.compat.gpu);
  console.log(`probeGpu: ${JSON.stringify(r)}; ${x.shown}`);
  test.skip(r.state === 'ok', 'this machine gives headless Chromium an adapter');
  expect(x.state).toBe('error');
  expect(x.shown).toContain('No desktop: ');
  expect(kernels).toEqual([]);
  await ctx.close();
});

test.describe('with a real adapter', () => {
  let browser;
  test.beforeAll(async () => { browser = await chromium.launch({ args: GPU_ARGS }); });
  test.afterAll(async () => { await browser?.close(); });
  const real = async (page) => {
    await page.goto('./compat.html');
    await page.waitForFunction(() => window.compatResult);
    const c = await page.evaluate(() => ({ gpu: window.compatResult.gpu, verdict: document.getElementById('verdict').textContent }));
    test.skip(c.gpu.state !== 'ok', `no adapter here: ${JSON.stringify(c.gpu)}`);
    return c;
  };

  test('the desktop boot goes on', async ({ baseURL }) => {
    const { ctx, page, kernels } = await open(browser, baseURL);
    expect((await real(page)).verdict).toContain('desktop included');
    const x = await run(page, 'gpu=1', GUEST);
    expect(x.error).toBeNull();
    expect(x.output).toContain('hi');
    expect(x.output).toContain('[gpu] host GPU:');
    expect(kernels.length).toBeGreaterThan(0);
    await ctx.close();
  });

  test('the adapter goes between the check and the Worker', async ({ baseURL }) => {
    const { ctx, page } = await open(browser, baseURL, { 'worker.ts': SIM['no adapter'][0] });
    await real(page);
    const x = await run(page, 'gpu=1', GUEST);
    expect(x.state).toBe('error');
    expect(x.error).toContain('No desktop: WebGPU could not be started (no WebGPU adapter)');
    expect(x.shown).toContain('chrome://gpu');
    await ctx.close();
  });

  test('the device is lost while the guest runs (a real device, destroyed)', async ({ baseURL }) => {
    test.skip(!fs.existsSync(IMG), `no ${IMG}`);
    test.setTimeout(180_000);
    const kill = `{ const a = GPUAdapter.prototype, f = a.requestDevice; let d;
      a.requestDevice = async function (...x) { return d = await f.apply(this, x); };
      new BroadcastChannel('kill').onmessage = () => d.destroy(); }\n`;
    const { ctx, page } = await open(browser, baseURL, { 'worker.ts': kill });
    await real(page);
    await page.goto('./?gpu=1&single=1&direct=1&XNU_DISK_RO=1');
    await page.waitForFunction(() => window.xnu);
    await page.setInputFiles('#file', IMG);
    await page.waitForFunction(() => window.xnu.ready || window.xnu.state === 'error', null, { timeout: 120_000, polling: 200 });
    expect(await page.evaluate(() => window.xnu.error)).toBeNull();
    await page.evaluate(() => new BroadcastChannel('kill').postMessage(1));
    await page.waitForFunction(() => /The graphics device was lost/.test(document.getElementById('status').textContent), null, { timeout: 30_000 });
    const x = await page.evaluate(() => ({ shown: document.getElementById('status').textContent, output: window.xnu.output, state: window.xnu.state }));
    expect(x.shown).toContain('Reload the page');
    expect(x.output).toContain('[gpu] The graphics device was lost');
    expect(x.state).toBe('running');
    await page.evaluate(() => window.xnu.type('echo still-$((40+2))\n'));   // the guest itself goes on
    await page.waitForFunction(() => /still-42/.test(window.xnu.output), null, { timeout: 60_000 });
    await ctx.close();
  });
});
