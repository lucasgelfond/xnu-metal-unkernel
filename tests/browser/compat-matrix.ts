// What web/compat.ts finds in each Playwright browser (web/compat.html's
// window.compatResult): the features the page needs, the kernel build it picks.
//   node compat-matrix.ts [BASE_URL]   (a running web/serve.ts; default http://localhost:8089/)
import { chromium, firefox, webkit, devices } from '@playwright/test';
const base = process.argv[2] || 'http://localhost:8089/';
for (const [name, bt, opts] of [['chromium', chromium, {}], ['firefox', firefox, {}], ['webkit', webkit, {}], ['mobile (Pixel 7)', chromium, devices['Pixel 7']]] as [string, typeof chromium, any][]) {
  const b = await bt.launch();
  const page = await (await b.newContext(opts)).newPage();
  await page.goto(base + 'compat.html');
  const r = await page.waitForFunction(() => window.compatResult, null, { timeout: 60000 }).then((h) => h.jsonValue());
  const p = r.page, w = r.worker;
  console.log(`${name} ${await b.version()}: build ${r.plan.build}; memory64 ${p.memory64} table64 ${p.table64} simd ${p.simd} bulk ${p.bulkMemory} ` +
    `isolated ${p.crossOriginIsolated} webgpu ${p.webgpu}/${w.webgpuAdapter} opfsSync ${w.opfsSync} fileReaderSync ${w.fileReaderSync} atomicsWait ${w.atomicsWait}` +
    `${r.blockers.length ? ' BLOCKED: ' + r.blockers.join('; ') : ''}`);
  await b.close();
}
