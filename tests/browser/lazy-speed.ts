// A make-disk.sh .dmg read on demand (web/lazydisk.ts), picked as a file and served by URL
// (?disk=, Range requests): time to a single-user prompt and a few commands, bytes read.
import { chromium, firefox, webkit } from '@playwright/test';
const [base, dmg, url, which] = [process.argv[2], process.argv[3], process.argv[4], (process.argv[5] || 'chromium,firefox,webkit').split(',')];
const B = { chromium, firefox, webkit };
for (const bn of which) {
  const b = await B[bn].launch();
  for (const [vn, q, file] of [['file', '', dmg], ['url', `&disk=${encodeURIComponent(url)}`, null]]) {
    const ctx = await b.newContext(); const page = await ctx.newPage();
    const t0 = Date.now(); let tP = null, tD = null, err = null;
    await page.goto(base + `?single=1${q}`);
    if (file) await page.setInputFiles('#file', file);
    try {
      await page.waitForFunction(() => /root# $/.test(window.xnu.output) || window.xnu.state === 'error', null, { timeout: 300000, polling: 200 });
      tP = (Date.now() - t0) / 1000;
      await page.evaluate(() => window.xnu.type('sw_vers; touch /tmp/x && echo w-ok; ls /usr/bin | wc -l; echo DONE-$((6*7))\n'));
      await page.waitForFunction(() => /DONE-42/.test(window.xnu.output) || window.xnu.state === 'error', null, { timeout: 300000, polling: 200 });
      tD = (Date.now() - t0) / 1000;
    } catch (e) { err = e.message.split('\n')[0]; }
    const ds = await page.evaluate(() => window.xnu.diskStats()).catch(() => null);
    const x = await page.evaluate(() => ({ s: window.xnu.state, e: window.xnu.error, st: document.getElementById('status').textContent, pv: (window.xnu.output.match(/ProductVersion:\s+(\S+)/) || [])[1], w: /w-ok/.test(window.xnu.output) })).catch(() => ({ s: 'crashed' }));
    console.log(`${bn.padEnd(9)} ${vn.padEnd(5)} prompt ${tP ?? '-'} s, done ${tD ?? '-'} s, ${x.s} ${x.pv || ''} write:${x.w} disk ${JSON.stringify(ds)} | ${(x.e || err || '').slice(0, 150)}`);
    await ctx.close();
  }
  await b.close();
}
