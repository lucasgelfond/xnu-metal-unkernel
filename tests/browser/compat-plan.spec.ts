// The kernel build and guest RAM the page picks (web/compat.ts plan, pickDram; web/worker.ts): the pure rules, then
// the page itself with an empty HFS+ disk (the kernel boots, mounts it and stops at the missing launchd).
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { plan, pickDram, fullBoot, moduleMemory64, gpu32Notice, MEM64 } from '../../web/compat.ts';

// headless Chrome has no WebGPU adapter without these (gpu.spec.ts)
test.use({ launchOptions: { args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=metal', '--enable-gpu'] } });
const CHROME = { wasm: true, memory64: true, table64: true, bulkMemory: true, moduleWorker: true, crossOriginIsolated: true, sharedArrayBuffer: true, deviceMemoryGiB: 16 };
const NO64 = { ...CHROME, memory64: false, table64: false, deviceMemoryGiB: null };
const SMALL = { ...CHROME, deviceMemoryGiB: 2 };
const P = (query, page = CHROME, env = {}) => plan(new URLSearchParams(query), env, page);

test('plan: which kernel', () => {
  for (const [query, page, env, build, full] of [
    ['', CHROME, {}, 'w32', true],                              // Shell; the Worker may go to memory64 for a Full boot
    ['gpu=1', CHROME, {}, 'w64', undefined],
    ['gpu=1&w32=1', CHROME, {}, 'w32', false],                  // the override holds for a Full boot too
    ['w32=1', CHROME, {}, 'w32', false],
    ['w32=0', CHROME, {}, 'w64', undefined],
    ['', CHROME, { XNU_DRAM_MIB: '2048' }, 'w32', true],
    ['', CHROME, { XNU_DRAM_MIB: '3072' }, 'w64', undefined],
    ['', NO64, {}, 'w32', undefined],
    ['gpu=1', NO64, {}, 'w32', undefined],
    ['gpu=1', { ...CHROME, table64: false }, {}, 'w32', undefined],
    ['', SMALL, {}, 'w32', false],
    ['gpu=1', SMALL, {}, 'w32', false],
    ['gpu=1&w32=0', SMALL, {}, 'w64', undefined],
    ['kernel=x.wasm', CHROME, {}, 'w32', undefined],            // a named module is never swapped
    ['kwemu=x.wasm', CHROME, {}, 'w32', undefined],
  ] as [string, any, Record<string, string>, string, boolean | undefined][]) {
    const pl = P(query, page, env);
    expect(`${query} ${pl.build} ${pl.fallback?.full}`).toBe(`${query} ${build} ${full}`);
  }
  expect(P('gpu=1').kernelUrl).toBe('build/xnu.wasm');
  expect(P('').fallback.kernelUrl).toBe('build/xnu.wasm');
  expect(P('', SMALL).fallback.build).toBe('w64');              // still the fallback when the site has no 32-bit kernel
});

test('RAM, Full boot, the module\'s memory, the GPU message', () => {
  const ram = (page, env, desktop) => pickDram(env, page, { desktop }).mib;
  expect([ram(CHROME, {}, false), ram(CHROME, {}, true), ram(SMALL, {}, true), ram({ ...CHROME, deviceMemoryGiB: 4 }, {}, true),
    ram({ ...CHROME, deviceMemoryGiB: null }, {}, true), ram(CHROME, { XNU_DRAM_MIB: '700' }, true), ram({ ...CHROME, deviceMemoryGiB: 8 }, {}, true)])
    .toEqual([1024, 4096, 512, 2048, 1024, 700, 4096]);
  expect(pickDram({}, CHROME, { desktop: true, memoryMiB: 4096 }).mib).toBe(2048);   // the browser's memory limit caps it at half
  expect(pickDram({}, CHROME, { desktop: true, memoryMiB: 8192 }).mib).toBe(4096);
  expect([fullBoot({ diskFile: {}, mode: 'multi' }), fullBoot({ diskUrl: 'x', mode: 'auto' }), fullBoot({ diskFile: {}, mode: 'single' }),
    fullBoot({ ramdisk: {}, mode: 'multi' })]).toEqual([true, true, false, false]);
  expect(moduleMemory64(MEM64)).toBe(true);
  expect(moduleMemory64(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 5, 3, 1, 0, 1]))).toBe(false);
  expect(gpu32Notice(NO64)).toContain('no WebAssembly memory64');
  expect(gpu32Notice(SMALL)).toContain('?w32=0');
  expect(gpu32Notice(CHROME)).toContain('remove ?w32=1');
});

const NOTICE = /\[gpu\] No host GPU: the guest can't open it on the 32-bit-memory kernel/;
for (const [name, query, init, want] of [
  ['Shell', 'single=1', null, { build: 'w32', dram: 1024, notice: false }],
  ['Full boot', 'multiuser=1', null, { build: 'w64', dram: 2048, notice: false }],
  ['Full boot, ?w32=1', 'multiuser=1&w32=1', null, { build: 'w32', dram: 1024, notice: false }],
  ['Full boot, small device', 'multiuser=1', 'small', { build: 'w32', dram: 512, notice: false }],
  ['?gpu=1', 'single=1&gpu=1', null, { build: 'w64', dram: 2048, notice: false }],
  ['?gpu=1, ?w32=1', 'single=1&gpu=1&w32=1', null, { build: 'w32', dram: 1024, notice: true }],
  ['?gpu=1, no memory64', 'single=1&gpu=1', 'no64', { build: 'w32', dram: 1024, notice: true }],
  ['Full boot, no memory64', 'multiuser=1', 'no64', { build: 'w32', dram: 1024, notice: false }],
]) {
  test(`page: ${name}`, async ({ page }, testInfo) => {
    test.skip(process.platform !== 'darwin', 'makes its disk with hdiutil');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xnu-plan-')), img = path.join(dir, 'empty.img');
    try {
      execFileSync('hdiutil', ['create', '-quiet', '-size', '64m', '-fs', 'HFS+', '-volname', 'testroot', '-layout', 'NONE', '-type', 'UDIF', img + '.dmg']);
      fs.renameSync(img + '.dmg', img);
      const mem = init === 'small' ? 2 : 16;   // what the device reports, whatever machine runs this
      await page.addInitScript((m) => Object.defineProperty(Navigator.prototype, 'deviceMemory', { get: () => m, configurable: true }), mem);
      // no memory64: the page's probe modules with a 64-bit memory or table do not validate
      if (init === 'no64') await page.addInitScript(() => {
        const v = WebAssembly.validate;
        WebAssembly.validate = (b) => !((b[8] === 5 && b[11] & 4) || (b[8] === 4 && b[12] & 4)) && v(b);
      });
      await page.goto(`./?XNU_TIMEOUT=60&${query}`);
      await page.waitForFunction(() => window.xnu);
      await page.setInputFiles('#file', img);
      await page.waitForFunction(() => window.xnu.state === 'done' || window.xnu.state === 'error', null, { timeout: 150_000, polling: 200 });
      const x = await page.evaluate(() => ({ build: window.xnu.compat.plan.build, stats: window.xnu.stats, error: window.xnu.error, output: window.xnu.output }));
      fs.writeFileSync(testInfo.outputPath('plan.log'), `${x.error || ''}\n${x.output}`);
      console.log(`${name}: ${x.build}, RAM ${x.stats?.dramMiB} MiB, VA top ${x.stats?.kvaTopMiB} MiB`);
      expect(x.error).toBeNull();
      expect(x.output).toContain('hfs: mounted testroot');
      expect({ build: x.build, dram: x.stats.dramMiB, notice: NOTICE.test(x.output) }).toEqual(want);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
}
