// Machine snapshots in the real Chrome page (installed Chrome, headed): save into OPFS, reload, resume.
//   node snapshot-chrome.mjs single save|resume --base http://127.0.0.1:8095/ --profile DIR --img IMG --out DIR
//   node snapshot-chrome.mjs desk   save|resume ...      (multi-user desktop, 1 CPU, GPU, 4 GiB; the resume is the timed run: take work/.timing-lock)
// The profile directory keeps OPFS between the two phases (the page is closed and Chrome restarted in between, as a user's reload or
// next visit is); the same image file is picked both times, as the page keys the disk's changes by its name, size and date.
// single: a variable and a file before the save, a file after it; the resume must show the first two and not the third.
// desk:   Dock seen, TextEdit opened once and quit, settle, save (xnu.saveMachine()); resume: seconds from picking the file to the saved
//         desktop on screen (a screenshot that matches the one taken at the save), then `open -a TextEdit` to its window (the white of its page).
import { createRequire } from 'node:module';
const { chromium } = createRequire(process.env.HOME + '/Projects/xnu-wasm/tests/browser/package.json')('@playwright/test');
import fs from 'node:fs'; import path from 'node:path'; import { execFileSync } from 'node:child_process';
const a = process.argv.slice(2), [kind, phase] = a, o = (n, d) => { const i = a.indexOf('--' + n); return i < 0 ? d : a[i + 1]; };
const base = o('base'), img = o('img'), out = o('out'), profile = o('profile'), settle = +o('settle', 60), keep = o('keep', '0') === '1';   // --keep 1: TextEdit stays open (window and all) at the save
fs.mkdirSync(out, { recursive: true });
const log = (m) => console.error(`[${new Date().toTimeString().slice(0, 8)}] ${m}`);
const sec = (t0) => +((Date.now() - t0) / 1000).toFixed(2);
const py = (code) => execFileSync('python3', ['-I', '-c', code]).toString();
const white = (f) => +py(`from PIL import Image
im=Image.open("${f}").convert("L");w,h=im.size;c=im.crop((w//5,h//5,w*4//5,h*4//5)).resize((160,120));d=list(c.getdata());print(sum(1 for p in d if p>=240)/len(d))`);
// fraction of a 160x120 grayscale thumbnail's pixels that differ by more than 24 levels
const differ = (f, g) => +py(`from PIL import Image
a=Image.open("${f}").convert("L").resize((160,120));b=Image.open("${g}").convert("L").resize((160,120))
print(sum(1 for x,y in zip(a.getdata(),b.getdata()) if abs(x-y)>24)/19200)`);
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: false, viewport: { width: 1100, height: 900 }, args: ['--enable-unsafe-webgpu', '--enable-gpu'] });
const page = ctx.pages()[0] ?? await ctx.newPage();
page.on('pageerror', (e) => log('pageerror ' + e.message));
const R = { kind, phase }, outp = () => page.evaluate(() => window.xnu?.output || '');
const waitOut = (re, ms) => page.waitForFunction((s) => new RegExp(s).test(window.xnu?.output || '') || window.xnu?.state === 'error', re.source, { timeout: ms, polling: 250 });
const shot = async (n) => { const f = path.join(out, n + '.png'); await page.screenshot({ path: f }).catch(() => {}); return f; };
let n = phase === 'resume' ? 5000 : 0;
// type a line, wait for its marker (the arithmetic keeps the echoed command from matching), return what it printed
async function sh(cmd, ms = 120000) {
  const k = 1000 + (n++), m = outp ? (await outp()).length : 0;
  await page.evaluate(([c, k]) => xnu.type(`${c}; echo DONE-$((${k}+1))\n`), [cmd, k]);
  await waitOut(new RegExp(`DONE-${k + 1}`), ms);
  return (await outp()).slice(m).split(`DONE-${k + 1}`)[0].replace(/\r/g, '').split('\n').slice(1).join('\n').trim();
}
const stats = (s) => JSON.stringify(s);
const single = kind === 'single';
const url = base + (single ? '?single=1&snapshot=1' : `?multiuser=1&gpu=1&fps=1&w32=0&XNU_DRAM_MIB=4096&snapshot=1`) + (phase === 'resume' ? '&resume=1' : '') + '&XNU_TIMEOUT=0' + (o('q') ? '&' + o('q') : '');   // --q 'cpus=1': more query
const prompt = single ? /root# $/ : /console shell \(pid \d+\)\s*[^]*xnu-wasm# /;   // the desktop: the shell line follows the one-time prep boot
try {
  const tGoto = Date.now();
  await page.goto(url);
  const t0 = Date.now(); await page.setInputFiles('#file', img);
  if (phase === 'save') {
    await waitOut(prompt, 2400000); R.prompt = sec(t0); log(`prompt ${R.prompt}`);
    if (single) {
      R.a1 = await sh('/sbin/mount -uw / ; VAR=hello42; echo before > /tmp/before.txt; sync; echo $((6*7)) $VAR; uname -sr; ls /usr/bin | wc -l');
      log('before: ' + R.a1);
    } else {
      await page.evaluate(() => xnu.type('set +H; n=0; while [ $n -lt 1500 ]; do n=$((n+1)); pgrep -x Dock >/dev/null && pgrep -x Finder >/dev/null && break; sleep 1; done; echo gi-dock-$((40+2))\n'));
      await waitOut(/gi-dock-42/, 2400000); R.dock = sec(t0); await shot('dock'); log(`dock ${R.dock}`);
      await page.waitForTimeout(60000); const b0 = white(await shot('pre-open')); R.baseWhite = b0;
      await page.evaluate(() => xnu.type('launchctl asuser 501 /usr/bin/open -a TextEdit; echo OPEN-$((40+1))\n'));
      const t = Date.now(); let seen = null;
      while (sec(t) < 900 && seen === null) { if (white(await shot('te-' + Math.floor(sec(t)))) > b0 + 0.12) seen = sec(t); await page.waitForTimeout(3000); }
      R.textEditSeen = seen; log(`TextEdit window ${seen}`);
      if (!keep) { await page.evaluate(() => xnu.type('pkill -x TextEdit; sleep 5; echo KILLED-$((40+2))\n')); await waitOut(/KILLED-42/, 900000); }
      await page.waitForTimeout(settle * 1000);
    }
    R.plan = await page.evaluate(() => ({ build: xnu.compat?.plan?.build, cpus: xnu.compat?.plan?.cpus, isolated: crossOriginIsolated, cores: navigator.hardwareConcurrency }));
    await shot('before-save');
    const t1 = Date.now();
    R.save = await page.evaluate(() => xnu.saveMachine());
    R.saveWall = sec(t1); log('save ' + stats(R.save));
    if (o('resave')) {   // --resave N: N more saves after waiting 30 s each (format 3 appends only the changed units): the incremental timing
      R.resaves = [];
      for (let i = 0; i < +o('resave'); i++) { await page.waitForTimeout(30000); const t = Date.now(); const r = await page.evaluate(() => xnu.saveMachine()); r.wall = sec(t); R.resaves.push(r); log('resave ' + stats(r)); }
    }
    await shot('saved');
    if (single) { R.a2 = await sh('echo after > /tmp/after.txt; sync; echo wrote'); log('after: ' + R.a2); }
    else await page.waitForTimeout(5000);   // the machine runs on (the disk diverges); the resume must not see that
    R.opfs = await page.evaluate(async () => { const d = await navigator.storage.getDirectory(), r = {}; for await (const [k, h] of d.entries()) if (h.kind === 'file') r[k] = (await h.getFile()).size; const e = await navigator.storage.estimate(); return { files: r, usage: e.usage }; });
  } else {   // resume
    R.t0 = t0 - tGoto;
    const t = Date.now(); let first = null, same = null, k = 0;
    const saved = path.join(out, 'saved.png');
    await page.waitForFunction(() => window.xnu?.resume || window.xnu?.state === 'error', null, { timeout: 240000, polling: 100 }).catch(async () => {
      R.debug = await page.evaluate(() => ({ state: xnu.state, ready: xnu.ready, error: xnu.error, gpuFrames: xnu.gpuFrames, status: document.querySelector('#status, .idle-status')?.textContent, snap: xnu.snapshot, outLen: xnu.output.length, snapLines: (xnu.output.match(/\[snapshot\][^\n]*/g) || []).slice(0, 5) })); log('no resume message: ' + JSON.stringify(R.debug));
    });
    R.resumeMsg = sec(t0); R.resume = await page.evaluate(() => window.xnu.resume) ?? (R.debug?.gpuFrames > 0 ? { ok: true, unannounced: true } : null); log('resume ' + stats(R.resume));
    if (!single && R.resume?.ok) {
      while (sec(t0) < 120 && same === null) {
        const f = await shot('r' + k++);
        if (first === null && (await page.evaluate(() => window.xnu.gpuFrames)) > 0) first = sec(t0);
        if (fs.existsSync(saved) && differ(f, saved) < 0.05) same = sec(t0);
        else await page.waitForTimeout(200);
      }
      R.firstGpuFrame = first; R.desktopOnScreen = same; log(`first gpu frame ${first}, saved desktop on screen ${same}`);
    }
    await waitOut(/(?:root|xnu-wasm)# /, 120000); R.promptAfter = sec(t0);
    if (single) {
      R.a1 = await sh('echo $((6*7)) $VAR; uname -sr; ls /usr/bin | wc -l'); R.before = await sh('cat /tmp/before.txt'); R.after = await sh('ls /tmp/after.txt 2>&1');
      log(`answers ${R.a1} | before: ${R.before} | after: ${R.after}`);
    } else if (R.resume?.ok && keep) {
      // TextEdit was left open (with its window) at the save: what is an app open now? a document into the running TextEdit, and a cold Calculator
      const settled = await shot('settled'); await page.waitForTimeout(15000);
      const openAndWatch = async (cmd, tag, ref) => {
        const t = Date.now(); let seen = null, i = 0, ret;
        await page.evaluate((c) => xnu.type(c), [cmd][0]);
        while (sec(t) < 300 && seen === null) { const f = await shot(`${tag}-${String(i++).padStart(3, '0')}`); if (differ(f, ref) > 0.02) seen = sec(t); await page.waitForTimeout(250); }
        return seen;
      };
      await sh('echo hi > /tmp/a.txt; echo hi2 > /tmp/b.txt', 60000);
      const ref1 = await shot('ref1');
      R.docIntoRunningTextEdit = await openAndWatch('launchctl asuser 501 /usr/bin/open -a TextEdit /tmp/a.txt\n', 'doc', ref1); log(`doc into running TextEdit: screen changed after ${R.docIntoRunningTextEdit}`);
      await page.waitForTimeout(10000); const ref2 = await shot('ref2');
      R.coldCalculator = await openAndWatch('launchctl asuser 501 /usr/bin/open -a Calculator\n', 'calc', ref2); log(`cold Calculator: screen changed after ${R.coldCalculator}`);
      R.desktopOnScreenCheck = R.desktopOnScreen;
    } else if (R.resume?.ok) {
      const base0 = white(await shot('settled')); R.baseWhite = base0;
      const tt = Date.now(), m = (await outp()).length; let seen = null, i = 0;
      await page.evaluate(() => xnu.type('launchctl asuser 501 /usr/bin/open -a TextEdit; echo OPEN-$((40+1))\n'));
      while (sec(tt) < 400 && seen === null) {
        const f = await shot(`te-${String(i++).padStart(3, '0')}`);
        if (white(f) > base0 + 0.12) seen = sec(tt);
        if (R.openReturned === undefined && /OPEN-41/.test((await outp()).slice(m))) R.openReturned = sec(tt);
        await page.waitForTimeout(1000);
      }
      R.textEditWindow = seen; log(`TextEdit window ${seen} after open (open returned ${R.openReturned})`);
      await shot('te-seen');
      // a second launch on the resumed machine (the first one's TextEdit quit, the desktop settled)
      await page.evaluate(() => xnu.type('pkill -x TextEdit; sleep 5; echo KILLED-$((40+2))\n')); await waitOut(/KILLED-42/, 300000);
      await page.waitForTimeout(20000);
      const base1 = white(await shot('settled2')); const t2 = Date.now(); let seen2 = null, j = 0;
      await page.evaluate(() => xnu.type('launchctl asuser 501 /usr/bin/open -a TextEdit; echo OPEN-$((40+3))\n'));
      while (sec(t2) < 400 && seen2 === null) { if (white(await shot(`te2-${String(j++).padStart(3, '0')}`)) > base1 + 0.12) seen2 = sec(t2); await page.waitForTimeout(1000); }
      R.textEditWindow2 = seen2; log(`TextEdit window, second launch ${seen2}`);
    }
    R.crashes = ((await outp()).match(/crash: pid \d+ \(\w+/g) || []);
  }
} catch (e) { R.error = e.message.split('\n')[0]; await shot('error'); log('ERROR ' + R.error); }
fs.writeFileSync(path.join(out, `output-${phase}.txt`), await outp().catch(() => ''));
fs.writeFileSync(path.join(out, `result-${phase}.json`), JSON.stringify(R, null, 1));
console.log(JSON.stringify(R));
await ctx.close();
