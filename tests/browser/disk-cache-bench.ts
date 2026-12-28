// Disk cost of a boot in Chrome, cold and warm: a picked image (setInputFiles) read in place with a persistent
// profile, so the OPFS read cache and overlay survive between boots.
//   node disk-cache-bench.ts BASE_URL IMAGE PROFILE_DIR [--cache=0|1] [--boots=2] [--query=single=1] [--cmd='...']
// Prints per boot: seconds to the prompt and to the commands, the disk counters (web/main.ts xnu.diskStats()).
// Timed runs: take work/.timing-lock first. Use a `cp -c` clone of the image; remove the profile afterwards.
import { chromium } from '@playwright/test';
const [base, img, profile] = process.argv.slice(2, 5);
const opt = (n, d) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || `--${n}=${d}`).split('=').slice(1).join('=');
const cache = opt('cache', 1), boots = Number(opt('boots', 2)), query = opt('query', 'single=1');
const dock = opt('dock', 0) === '1';   // multi-user: after the console prompt, poll for the Dock process
const cmd = opt('cmd', 'sw_vers; ls /usr/bin | wc -l; cat /usr/bin/* > /dev/null 2>&1; touch /tmp/x && echo w-ok; echo DONE-$((6*7))');
for (let i = 0; i < boots; i++) {
  const ctx = await chromium.launchPersistentContext(profile, { headless: true });
  const page = ctx.pages()[0] || await ctx.newPage();
  const t0 = Date.now(); let tP = null, tD = null, err = null;
  await page.goto(`${base}?${query}${cache === '0' ? '&cache=0' : ''}`);
  await page.setInputFiles('#file', img);
  try {
    await page.waitForFunction((d) => (d ? window.xnu.phase === 'ready' || /# $/.test(window.xnu.output) : /root# $/.test(window.xnu.output)) || window.xnu.state === 'error', dock, { timeout: 1500000, polling: 250 });
    tP = (Date.now() - t0) / 1000;
    if (dock) {
      for (;;) {
        await page.evaluate(() => window.xnu.type('pgrep -x Dock >/dev/null && echo DOCK-UP$((1+1))\n'));
        await new Promise((r) => setTimeout(r, 10000));
        if (await page.evaluate(() => /DOCK-UP2/.test(window.xnu.output) || window.xnu.state === 'error')) break;
        if (Date.now() - t0 > 1500000) break;
      }
    } else {
      await page.evaluate((c) => window.xnu.type(c + '\n'), cmd);
      await page.waitForFunction(() => /DONE-42/.test(window.xnu.output) || window.xnu.state === 'error', null, { timeout: 1500000, polling: 250 });
    }
    tD = (Date.now() - t0) / 1000;
  } catch (e) { err = e.message.split('\n')[0]; }
  const ds = await page.evaluate(() => window.xnu.diskStats()).catch(() => null);
  const x: any = await page.evaluate(() => ({ s: window.xnu.state, e: window.xnu.error, st: document.getElementById('status').textContent })).catch(() => ({ s: 'crashed' }));
  const est = await page.evaluate(async () => Math.round((await navigator.storage.estimate()).usage / 2 ** 20)).catch(() => null);
  console.log(`boot ${i + 1} cache=${cache}: prompt ${tP} s, commands ${tD} s, ${x.s}, opfs ${est} MiB, ${x.e || err || ''}\n  ${JSON.stringify(ds)}\n  ${x.st}`);
  await ctx.close();
}
