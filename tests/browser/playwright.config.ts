// Browser tests: the same boot cases as tests/guests/run.py, in a real
// browser, through the page a user sees (web/).
//   cd tests/browser && npm install && npx playwright install chromium && npx playwright test
// XNU_BUILD: boot-iter.sh's output dir (default ../../work/bi).
// XNU_BROWSERS: which projects run (comma list; default chromium):
//   chromium, firefox, webkit (Safari's engine), mobile (Chromium as a Pixel 7),
//   and the same with -w64 (chromium-w64, webkit-w64, ...): the memory64 kernel
//   (?w32=0) instead of the default 32-bit-memory one (build/xnu32.wasm,
//   tools/xnu-link/lower32.sh; web/compat.ts plan). `XNU_BROWSERS=all` runs every one.
//   npx playwright install firefox webkit
import { defineConfig, devices } from '@playwright/test';
const port = Number(process.env.PORT || 8089);
const ALL = {
  chromium: { use: { ...devices['Desktop Chrome'] } },
  firefox: { use: { ...devices['Desktop Firefox'] } },
  webkit: { use: { ...devices['Desktop Safari'] } },
  mobile: { use: { ...devices['Pixel 7'] } },
};
for (const [k, v] of Object.entries({ ...ALL })) ALL[`${k}-w64`] = { use: { ...v.use, xnuQuery: 'w32=0' } };
const want = (process.env.XNU_BROWSERS || 'chromium').split(',').map((s) => s.trim()).filter(Boolean);
const names = want.includes('all') ? Object.keys(ALL) : want;
export default defineConfig({
  testDir: '.',
  timeout: 180_000,
  workers: Number(process.env.JOBS || 2),
  reporter: [['list']],
  use: { baseURL: `http://localhost:${port}/` },
  webServer: {
    // the page is a Svelte build (web/ui -> web/): rebuild it first (about a second)
    command: `npm --prefix ../../web run build && node ../../web/serve.ts --port ${port}`,
    url: `http://localhost:${port}/`,
    reuseExistingServer: true,
  },
  projects: names.map((name) => {
    if (!ALL[name]) throw new Error(`XNU_BROWSERS: unknown project ${name} (${Object.keys(ALL).join(', ')})`);
    return { name, ...ALL[name] };
  }),
});
