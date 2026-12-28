#!/usr/bin/env node
// The macOS desktop in Chrome, driven the way a person does it (see README.md): boot to the Dock, move the pointer,
// open Finder and Calculator (7 x 6 = 42 by mouse), type into TextEdit (Shift too), shut down cleanly, boot the same
// profile again, find the windows restored. Every wait polls a pixel or log condition up to a generous timeout (the GUI
// takes minutes per action); every step prints PASS/FAIL with its duration; JSON and screenshots go to --out.
//
//   node tests/desktop/smoke.ts --site DIR --image FILE [--profile DIR] [--out DIR] [--dram 4096] [--port 8798]
//        [--timeout SECONDS (per step, default 1800)] [--baseline FILE [--update-baseline]] [--strict] [--headless]
//        [--query 'extra=1&...'] [--no-server] [--allow-drops N] [--drag-seconds 8] [--min-fps F] [--text 'Hello World XNU 42']
//
// Exit code: 0 all steps passed (and nothing slower than 1.5x the baseline), 1 otherwise, 2 bad arguments.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import * as P from './pix.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const { chromium } = createRequire(path.join(HERE, '../browser/package.json'))('playwright');

// ---- arguments ----------------------------------------------------------------------------------------------------
const FLAGS = new Set(['strict', 'headless', 'no-server', 'update-baseline', 'help']);
const args: Record<string, any> = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (!a.startsWith('--')) { console.error(`unexpected argument ${a}`); process.exit(2); }
  const k = a.slice(2);
  if (FLAGS.has(k)) args[k] = true; else args[k] = process.argv[++i];
}
if (args.help || !args.site || !args.image) {
  console.error('usage: node tests/desktop/smoke.ts --site DIR --image FILE [--profile DIR] [--out DIR] [--dram MIB] [--port N] [--timeout SECONDS]\n' +
    '       [--baseline FILE [--update-baseline]] [--strict] [--headless] [--query STR] [--no-server] [--allow-drops N] [--drag-seconds N] [--min-fps F] [--text STR]');
  process.exit(args.help ? 0 : 2);
}
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const OUT = path.resolve(args.out ?? path.join(HERE, 'out', stamp));
const PROFILE = path.resolve(args.profile ?? path.join(OUT, 'profile'));
const SITE = path.resolve(args.site), IMAGE = path.resolve(args.image);
const PORT = Number(args.port ?? 8798), DRAM = Number(args.dram ?? 4096);
const TIMEOUT = Number(args.timeout ?? 1800) * 1000;
const TEXT = args.text ?? 'Hello World XNU 42';
const DRAG_MS = Number(args['drag-seconds'] ?? 8) * 1000;
const ALLOW_DROPS = Number(args['allow-drops'] ?? 0);
for (const [what, f] of [['--site', SITE], ['--image', IMAGE]]) if (!fs.existsSync(f)) { console.error(`${what}: ${f} does not exist`); process.exit(2); }
fs.mkdirSync(OUT, { recursive: true }); fs.mkdirSync(PROFILE, { recursive: true });
const QUERY = `multiuser=1&gpu=1&fps=1&w32=0&XNU_DRAM_MIB=${DRAM}&XNU_BOOTARGS=-disable_aslr${args.query ? '&' + args.query : ''}`;
const URL0 = `http://localhost:${PORT}/?${QUERY}`;
// the console prompt anywhere in the output: the guest's log keeps printing after it, so it is rarely the last line
const SHELL_PROMPT = /xnu-wasm# /;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REF = JSON.parse(fs.readFileSync(path.join(HERE, 'ref/calc-42.json'), 'utf8'));

// ---- results and steps -----------------------------------------------------------------------------------------------
const result: Record<string, any> = { started: new Date().toISOString(), args: { dram: DRAM, query: QUERY, timeoutS: TIMEOUT / 1000, text: TEXT }, steps: [], counters: {} as Record<string, any>, notes: [], ok: false };
let failed = false;
const t0 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(5)}s] ${s}`);
const note = (s) => { result.notes.push(s); log(`note: ${s}`); };
class StepFail extends Error {}
const fail = (msg) => { throw new StepFail(msg); };

// a step: runs fn; fn may return a detail string or { detail, ...data }; after a failure the rest are skipped (they depend on it)
async function step(name, fn, { always = false } = {}) {
  if (failed && !always) { result.steps.push({ name, status: 'skip', ms: 0 }); log(`SKIP ${name} (an earlier step failed)`); return null; }
  const s = Date.now(); let r = null, rec;
  try {
    r = await fn();
    const detail = typeof r === 'string' ? r : r?.detail ?? '';
    rec = { name, status: 'pass', ms: Date.now() - s, detail, ...(r && typeof r === 'object' ? { data: r.data } : {}) };
    log(`PASS ${name} ${(rec.ms / 1000).toFixed(1)}s ${detail}`);
  } catch (e) {
    failed = true;
    rec = { name, status: 'fail', ms: Date.now() - s, detail: e.message };
    if (!(e instanceof StepFail) && !(e instanceof WaitTimeout)) rec.stack = e.stack;
    try { rec.screenshot = await saveShot(`fail-${name.replace(/\W+/g, '-')}`); } catch (e2) { rec.screenshotError = e2.message; }
    try { rec.outputTail = (await outputTail(40)); } catch { /* page gone */ }
    log(`FAIL ${name} ${(rec.ms / 1000).toFixed(1)}s ${e.message}`);
  }
  result.steps.push(rec);
  return rec.status === 'pass' ? r : null;
}

class WaitTimeout extends Error {}
// poll fn() every `every` ms until it returns something truthy; fails fast when the page crashed or the guest reported an error
async function waitFor(what, fn, { timeout = TIMEOUT, every = 2000 } = {}) {
  const s = Date.now(); let last;
  for (;;) {
    if (dead) throw new StepFail(`${what}: ${dead}`);
    last = await fn();
    if (last) return last;
    if (Date.now() - s > timeout) throw new WaitTimeout(`${what}: not within ${(timeout / 1000).toFixed(0)} s`);
    await sleep(every);
  }
}

// ---- the preview server and the browser -----------------------------------------------------------------------------------
let server = null, ctx = null, page = null, dead = null, pageErrors = [];
const up = (port) => new Promise((res) => { const r = http.get({ host: 'localhost', port, path: '/', timeout: 2000 }, (m) => { m.resume(); res(true); }); r.on('error', () => res(false)); r.on('timeout', () => { r.destroy(); res(false); }); });
async function startServer() {
  if (args['no-server']) { if (!await up(PORT)) fail(`--no-server: nothing on port ${PORT}`); return `using the server on ${PORT}`; }
  if (await up(PORT)) fail(`port ${PORT} is already in use (pass --no-server to use it, or --port)`);
  server = spawn(process.execPath, [path.join(ROOT, 'deploy/preview.ts'), '--dir', SITE, '--port', String(PORT)], { stdio: ['ignore', fs.openSync(path.join(OUT, 'preview.log'), 'w'), 'inherit'] });
  let exited = null; server.on('exit', (c) => { exited = c; });
  await waitFor('preview server', async () => { if (exited !== null) fail(`preview server exited with ${exited}`); return up(PORT); }, { timeout: 60000, every: 500 });
  return `preview of ${path.basename(SITE)} on ${PORT}`;
}

async function launch() {
  dead = null; pageErrors = [];
  ctx = await chromium.launchPersistentContext(PROFILE, {
    headless: !!args.headless, viewport: { width: 1280, height: 1000 },
    args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=metal', '--enable-gpu', '--unlimited-storage',
      // the display may sleep or the window be covered: Chrome must go on drawing it
      '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'],
  });
  page = ctx.pages()[0] ?? await ctx.newPage();
  page.on('pageerror', (e) => { pageErrors.push(e.message.slice(0, 300)); log(`pageerror ${e.message.slice(0, 160)}`); });
  page.on('crash', () => { dead = 'the page crashed'; });
  // a missing favicon or a probe's 404 is the browser's message about a resource, not an error in the page
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) pageErrors.push(`console: ${m.text().slice(0, 300)}`); });
  await page.goto(URL0);
  await page.locator('#file').setInputFiles(IMAGE);
}
async function closeBrowser() { try { await ctx?.close(); } catch { /* already gone */ } ctx = null; page = null; }

const xnuState = () => page.evaluate(() => ({ state: window.xnu?.state, phase: window.xnu?.phase, error: window.xnu?.error ?? null, status: window.xnu?.status ?? '', frames: window.xnu?.gpuFrames ?? 0, result: window.xnu?.result ?? null }));
const outputTail = (n) => page.evaluate((n) => (window.xnu?.output ?? '').split('\n').slice(-n).join('\n'), n);

// ---- pictures ---------------------------------------------------------------------------------------------------------------
// #gpuscreen is in the page only once the first GPU frame is shown: wait for it
async function canvasBox() {
  let b = null; const t = Date.now();
  while (!(b = await page.locator('#gpuscreen').boundingBox().catch(() => null))) {
    if (dead) throw new StepFail(dead);
    if (Date.now() - t > TIMEOUT) throw new StepFail('no #gpuscreen on the page (no GPU frame yet?)');
    await sleep(2000);
  }
  return b;
}
async function shot() {
  const b = await canvasBox();
  const buf = await page.screenshot({ clip: { x: b.x, y: b.y, width: b.width, height: b.height } });
  return { buf, im: P.decodePng(buf) };
}
async function saveShot(name) { const { buf } = await shot(); const f = path.join(OUT, `${name}.png`); fs.writeFileSync(f, buf); return path.basename(f); }
const pointer = {
  async move(x, y, steps = 12) { const b = await canvasBox(); await page.mouse.move(b.x + x, b.y + y, { steps }); },
  async click(x, y, { count = 1 } = {}) { const b = await canvasBox(); await page.mouse.move(b.x + x, b.y + y, { steps: 8 }); await sleep(400); for (let i = 0; i < count; i++) { await page.mouse.down(); await sleep(80); await page.mouse.up(); await sleep(count > 1 ? 120 : 0); } },
};

// ---- the console shell (xnu.type) -----------------------------------------------------------------------------------------
let shellN = 0;
// Runs one command in the guest's console shell (root); returns { out, code }. The marker has the exit code after a colon: the
// echo of what we typed has "$?" there, not digits, so only the real output matches.
async function sh(cmd, { timeout = TIMEOUT } = {}) {
  await waitFor('console shell prompt', async () => SHELL_PROMPT.test(await page.evaluate(() => window.xnu?.output ?? '')), { timeout, every: 2000 });
  const id = `${Date.now().toString(36)}${shellN++}`;
  const start = await page.evaluate(() => window.xnu.output.length);
  const line = `{ ${cmd}; } 2>&1; echo XT${id}:$?\n`;   // one line
  for (let i = 0; i < line.length; i += 40) { await page.evaluate((t) => window.xnu.type(t), line.slice(i, i + 40)); await sleep(60); }
  const rx = new RegExp(`XT${id}:(\\d+)`);
  const text = await waitFor(`shell command ${cmd.slice(0, 60)}`, async () => { const t = await page.evaluate((s) => window.xnu.output.slice(s), start); return rx.test(t) ? t : null; }, { timeout, every: 1500 });
  const code = Number(rx.exec(text)[1]);
  return { out: text.slice(0, text.search(rx)).trim(), code };   // (with the echo of the command line, if the tty echoes)
}
const asUser = (cmd) => `launchctl asuser 501 ${cmd}`;
// `open` fails while login is still setting up (LaunchServices is not ready): try again until it succeeds or the time is up
async function openIt(target) {
  const t0 = Date.now(); let r, tries = 0;
  for (;;) {
    tries++; r = await sh(asUser(`/usr/bin/open ${target}`));
    if (r.code === 0 || Date.now() - t0 > TIMEOUT) break;
    await sleep(20000);
  }
  if (r.code !== 0) note(`open ${target} exited ${r.code} after ${tries} tries: ${r.out.slice(0, 200)}`);
  else if (tries > 1) note(`open ${target} succeeded at try ${tries} (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  return r;
}

// ---- steps' pieces -------------------------------------------------------------------------------------------------------
async function bootToRunning() {
  await waitFor('the page to run', async () => { const s = await xnuState(); if (s.state === 'error' || s.error) fail(`page state ${s.state}: ${s.error ?? s.status}`); return s.state === 'running'; }, { timeout: TIMEOUT * 2, every: 1000 });
  const s = await xnuState();
  return `state running, phase ${s.phase}`;
}
async function toDock() {
  let streak = 0, last = null;
  await waitFor('the Dock', async () => {
    const s = await xnuState(); if (s.state === 'error' || s.error) fail(`page state ${s.state}: ${s.error ?? s.status}`);
    if (s.state === 'done') fail(`the guest ended before the Dock appeared (${s.result})`);
    const { im } = await shot(); last = P.dockStats(im);
    streak = P.dockVisible(im) ? streak + 1 : 0; return streak >= 2;   // two pictures in a row: the boot logo's pictures do not qualify
  }, { timeout: TIMEOUT * 2, every: 3000 });
  return `Dock band: ${last.colors} colours, ${(100 * last.far).toFixed(0)}% off the band's main colour`;
}

// The pointer, with the wait cursor in mind. The cursor is part of the picture, so a pointer that arrives changes the pixels
// around its hotspot. While the guest is busy the cursor is the spinning wait cursor, which also changes pixels in place; so (1) the
// place the cursor arrives at must differ from before, that is the evidence the move got there, and (2) the place it left counts
// only when it was still before the move (else the animation alone would make it differ).
const cursorRect = (x, y) => [x - 8, y - 8, 44, 52];   // the arrow hangs right/below its hotspot; the wait cursor is centred on it
async function pointerSteps() {
  const { im: i0 } = await shot();
  const A: [number, number] = [Math.round(i0.w * 0.3), Math.round(i0.h * 0.35)], B: [number, number] = [Math.round(i0.w * 0.62), Math.round(i0.h * 0.5)];
  await pointer.move(...A);
  await waitFor('the pointer to arrive at the first point', async () => { const { im } = await shot(); return P.diffFraction(i0, im, cursorRect(...A)) > 0.01 ? im : null; });
  await sleep(1500);
  const { im: before } = await shot();
  await sleep(1500);
  const { im: again } = await shot();
  const animatedA = P.diffFraction(before, again, cursorRect(...A)) > 0.01;   // the wait cursor spins at A
  await pointer.move(...B);
  await waitFor('the pointer to arrive at the second point', async () => {
    const { im } = await shot();
    const atB = P.diffFraction(before, im, cursorRect(...B)) > 0.01;
    const leftA = animatedA ? true : P.diffFraction(before, im, cursorRect(...A)) > 0.01;
    return atB && leftA;
  });
  await saveShot('pointer');
  return `moved ${A} -> ${B}${animatedA ? ' (wait cursor was showing: its departure was not used as evidence)' : ''}`;
}

let finderWin = null;
async function openFinder() {
  const { im: before } = await shot();
  await openIt('/System/Applications');
  const win = await waitFor('a Finder window', async () => {
    const { im } = await shot(); const w = P.findLightWindow(im);
    return w && P.diffFraction(before, im, [w.x, w.y, w.w, w.h]) > 0.1 ? w : null;
  });
  finderWin = win;
  await saveShot('finder');
  return `window ${win.w}x${win.h} at ${win.x},${win.y}`;
}

// Window drag: press in the toolbar's empty strip near the top, sweep left/right for DRAG_MS, measure the frames the page drew.
async function dragStep() {
  let { im } = await shot(); const w0 = P.findLightWindow(im) ?? finderWin;
  const gx = Math.round(w0.x + w0.w * 0.55), gy = Math.round(w0.y + 10);
  const f0 = (await page.evaluate(() => window.xnu.gpuStats()))?.frames;
  const b = await canvasBox(); const t = Date.now(); let moves = 0, peak = 0;
  await page.mouse.move(b.x + gx, b.y + gy, { steps: 6 }); await sleep(300); await page.mouse.down();
  for (let phase = 0; Date.now() - t < DRAG_MS; phase++) {
    const x = gx + Math.round(60 * Math.sin(phase / 6)) + Math.min(60, phase * 2), y = gy + Math.round(Math.min(40, phase));
    await page.mouse.move(b.x + x, b.y + y, { steps: 2 }); moves++; await sleep(30);
    if (phase % 20 === 19) peak = Math.max(peak, (await page.evaluate(() => window.xnu.gpuStats()))?.frames?.fps ?? 0);
  }
  await page.mouse.move(b.x + gx + 60, b.y + gy + 40, { steps: 2 }); await page.mouse.up();
  const secs = (Date.now() - t) / 1000;
  const f1 = (await page.evaluate(() => window.xnu.gpuStats()))?.frames;
  const drawn = f0 && f1 ? f1.drawn - f0.drawn : null;
  const fps = drawn === null ? null : +(drawn / secs).toFixed(1);
  const moved = await waitFor('the window to follow the drag', async () => { ({ im } = await shot()); const w = P.findLightWindow(im); return w && Math.hypot(w.x - w0.x, w.y - w0.y) > 20 ? w : null; });
  finderWin = moved;
  result.counters.dragFps = { drawnPerSecond: fps, peakFps: peak, moves, seconds: +secs.toFixed(1), windowMovedBy: [moved.x - w0.x, moved.y - w0.y] };
  if (args['min-fps'] && (fps ?? 0) < Number(args['min-fps'])) fail(`${fps} frames/s while dragging, below --min-fps ${args['min-fps']}`);
  await saveShot('drag');
  return `${fps} frames/s drawn while dragging (peak counter ${peak}), window moved ${moved.x - w0.x},${moved.y - w0.y}`;
}

let calcInfo = null;
async function openCalculator() {
  let { im } = await shot(); const win = P.findLightWindow(im) ?? finderWin;
  const icon = win && P.findFinderIcon(im, win, 'Calculator');
  const seen = async () => { const { im: i } = await shot(); return P.findCalculator(i); };
  let how;
  if (icon) {
    await pointer.click(icon.x, icon.y, { count: 2 });
    how = 'double click in Finder';
    try { calcInfo = await waitFor('Calculator after the double click', seen, { timeout: TIMEOUT / 2 }); }
    catch (e) { if (!(e instanceof WaitTimeout)) throw e; note('the double click opened nothing in time; falling back to open -a'); how = null; }
  } else note('Calculator icon not found in the Finder window (not scrolled to it, or another layout); using open -a');
  if (!calcInfo) {
    await openIt('-a Calculator');
    calcInfo = await waitFor('Calculator after open -a', seen);
    how = 'open -a Calculator' + (icon ? ' (double click failed)' : ' (icon not found)');
  }
  await saveShot('calculator');
  return { detail: `${how}; operator column at ${calcInfo.ox | 0},${calcInfo.oy | 0}, ${calcInfo.discs} discs found`, data: { how } };
}

// the geometry of the keys is calcInfo.buttons (pix.ts CALC), found again before the clicks since the window may have moved
async function sevenTimesSix() {
  let { im } = await shot(); let c = P.findCalculator(im);
  if (!c) fail('the Calculator window is not found (its operator buttons are not orange: inactive?)');
  const dockTop = im.h * 0.9;
  const keys = ['7', '*', '6'];
  for (const k of keys) {
    const [x, y] = c.buttons[k];
    if (y > dockTop || y > im.h - 10) fail(`key ${k} at ${x},${y} is behind the Dock`);
    const prev = im;
    await pointer.click(x, y);
    await waitFor(`the read-out to change after key ${k}`, async () => { ({ im } = await shot()); return P.diffFraction(prev, im, c.display) > 0.01 ? true : null; });
    c = P.findCalculator(im) ?? c;
  }
  const [ex, ey] = c.buttons['='];
  if (ey < dockTop - 30) { await pointer.click(ex, ey); }   // the = key is visible: click it
  else { await page.keyboard.press('Enter'); note('the = key is behind the Dock: pressed Return instead'); }
  let score = 0;
  await waitFor('42 in the read-out', async () => { ({ im } = await shot()); c = P.findCalculator(im) ?? c; score = P.calcDisplayScore(im, c, REF); return score >= 0.8; });
  await saveShot('calculator-42');
  return `read-out matches 7x6 / 42 (ink score ${score.toFixed(2)})`;
}

// TextEdit: typed through the keyboard (Shift+letter for capitals). Verified in the guest, three ways, strongest first:
//  1. osascript asks TextEdit for the text of its front document (an Apple event: no screen scraping; may be refused by the
//     guest's privacy rules for a root caller),
//  2. TextEdit's autosave (~/Library/Containers/com.apple.TextEdit/.../Autosave Information, written a few seconds after
//     an edit): textutil converts the RTF to text,
//  3. pixels only (weak): dark text pixels appeared in the document's text area. Fails under --strict.
let textVerifiedBy = null;
const KEYS = (text) => [...text].map((ch) => /[A-Z]/.test(ch) ? `Shift+Key${ch}` : /[a-z]/.test(ch) ? `Key${ch.toUpperCase()}` : /[0-9]/.test(ch) ? `Digit${ch}` : ch === ' ' ? 'Space' : ch === '.' ? 'Period' : ch === ',' ? 'Comma' : null);
async function guestText() {
  const q1 = await sh(`${asUser('/usr/bin/osascript -e \'tell application "TextEdit" to get text of document 1\'')}`, { timeout: 120000 }).catch((e) => ({ code: -1, out: String(e.message) }));
  if (q1.code === 0 && q1.out.includes(TEXT)) return { by: 'osascript (text of document 1)', text: q1.out };
  const q2 = await sh(`for f in /Users/*/Library/Containers/com.apple.TextEdit/Data/Library/Autosave\\ Information/* /Users/*/Library/Autosave\\ Information/*; do [ -f "$f" ] && /usr/bin/textutil -convert txt -stdout "$f" 2>/dev/null; done`, { timeout: 120000 });
  if (q2.out.includes(TEXT)) return { by: 'TextEdit autosave file via textutil', text: q2.out };
  return { by: null, tried: `osascript exit ${q1.code}: ${q1.out.slice(0, 100)} | autosave: ${q2.out.slice(0, 100)}` };
}
async function textEdit() {
  const { im: before } = await shot(); const lw0 = P.findLightWindow(before);
  await openIt('-a TextEdit');
  const win = await waitFor('a TextEdit window', async () => {
    const { im } = await shot(); const w = P.findLightWindow(im); if (!w) return null;
    const changed = !lw0 || Math.hypot(w.x - lw0.x, w.y - lw0.y) > 15 || Math.abs(w.h - lw0.h) > 40 || Math.abs(w.w - lw0.w) > 40;
    return changed ? w : null;
  });
  await saveShot('textedit-open');
  await pointer.click(Math.round(win.x + win.w * 0.5), Math.round(win.y + win.h * 0.5));   // focus the page's canvas and the text area
  await sleep(1500);
  const keys = KEYS(TEXT); if (keys.includes(null)) fail(`--text has a character without a key in the table: ${TEXT}`);
  for (const k of keys) { await page.keyboard.press(k, { delay: 40 }); await sleep(120); }
  await saveShot('textedit-typed');
  // 1 and 2: poll the guest (the guest is slow; the autosave takes a while)
  let g: { by: any; text?: any; tried?: any } = { by: null };
  try { g = await waitFor('the typed text in the guest', async () => { const r2 = await guestText(); return r2.by ? r2 : null; }, { timeout: Math.min(TIMEOUT, 900000), every: 15000 }); }
  catch (e) { if (!(e instanceof WaitTimeout)) throw e; }
  if (g.by) { textVerifiedBy = g.by; return { detail: `"${TEXT}" read back by ${g.by}`, data: { verifiedBy: g.by } }; }
  // 3: weak
  const { im } = await shot(); const w2 = P.findLightWindow(im) ?? win;
  const dark = (() => { let n = 0; for (let y = w2.y + Math.round(w2.h * 0.3); y < w2.y + Math.round(w2.h * 0.3) + 24; y++) for (let x = w2.x + 4; x < w2.x + 300; x++) { const [r, gg, b] = P.px(im, x, y); if (P.lum(r, gg, b) < 90) n++; } return n; })();
  note(`the typed text could not be read back from the guest (${g.tried ?? 'timeout'})`);
  if (args.strict) fail('--strict: no guest-side read-back of the text');
  if (dark < 40) fail(`no guest-side read-back, and no text-like dark pixels in the text area (${dark})`);
  textVerifiedBy = 'pixels (weak)';
  return { detail: `WEAK: only pixels show text (${dark} dark pixels in the first line); guest read-back failed`, data: { verifiedBy: 'pixels (weak)' } };
}

async function counters(label) {
  const c = await page.evaluate(async () => {
    const out = window.xnu.output ?? '';
    const crashes = [...out.matchAll(/xnu-wasm: crash: pid (\d+) \(([^)]*)\)/g)].map((m) => m[2]);
    let gpu = null; try { gpu = await Promise.race([window.xnu.gpuStats(), new Promise((r) => setTimeout(() => r(undefined), 20000))]); } catch { /* gone */ }
    return { crashes, gpu, error: window.xnu.error ?? null, outputLines: out.split('\n').length, halted: /CPU halted|PowerOff/.test(out) };
  });
  const byProc = {}; for (const n of c.crashes) byProc[n] = (byProc[n] ?? 0) + 1;
  const g = c.gpu ?? {};
  const drops = (Object.values(g.drops?.byKind ?? {}) as number[]).reduce((a, b) => a + b, 0);
  const rec = { crashesByProcess: byProc, gpu: { refusals: g.refusals ?? null, memoryRefused: g.memoryRefused ?? null, pipelineErrors: g.pipelineErrors ?? null, drops, dropKinds: g.drops?.byKind ?? null, fps: g.frames?.fps ?? null, longestGapMs: g.frames?.longestGapMs ?? null, presents: g.frames?.presents ?? null },
    pageErrors: [...pageErrors], guestError: c.error };
  result.counters[label] = rec;
  const bad = [];
  if (rec.pageErrors.length) bad.push(`${rec.pageErrors.length} page errors`);
  if (rec.guestError) bad.push(`guest error ${rec.guestError}`);
  if (c.gpu && (rec.gpu.refusals || rec.gpu.memoryRefused || rec.gpu.pipelineErrors)) bad.push(`GPU refusals ${rec.gpu.refusals}/${rec.gpu.memoryRefused}, pipeline errors ${rec.gpu.pipelineErrors}`);
  if (drops > ALLOW_DROPS) bad.push(`${drops} dropped GPU commands (${JSON.stringify(rec.gpu.dropKinds)})`);
  return { rec, bad, crashes: c.crashes.length };
}

async function counterStep(label) {
  if (!page) return 'no page (the browser never started)';
  const { rec, bad, crashes } = await counters(label);
  const crashList = Object.entries(rec.crashesByProcess).map(([k, v]) => `${k} x${v}`).join(', ') || 'none';
  const msg = `crashes: ${crashList}; refusals ${rec.gpu.refusals}, drops ${rec.gpu.drops}, page errors ${rec.pageErrors.length}, fps ${rec.gpu.fps}`;
  if (bad.length) fail(`${bad.join('; ')} (${msg})`);   // crashes are judged against the baseline in the end
  return msg;
}

async function shutdown() {
  // type it without waiting for the marker (the shell goes away)
  await waitFor('console shell prompt', async () => SHELL_PROMPT.test(await page.evaluate(() => window.xnu?.output ?? '')), { every: 2000 });
  await page.evaluate(() => window.xnu.type('shutdown -h now\n'));
  await waitFor('the guest to shut down', async () => { const s = await xnuState(); if (s.state === 'error') fail(`error during shutdown: ${s.error}`); return s.state === 'done'; }, { every: 3000 });
  const { halted, res } = await page.evaluate(() => ({ halted: /CPU halted|PowerOff/.test(window.xnu.output), res: String(window.xnu.result) }));
  if (!halted && !/guest shut down/.test(res)) fail(`state done but no 'CPU halted'/'PowerOff' line and result is "${res}"`);
  return `state done, ${halted ? "'CPU halted'/'PowerOff' line present" : 'no halt line, result: ' + res}`;
}

async function restored() {
  // windows come back some time after the Dock (their apps relaunch): poll
  let calc = null, light = null;
  try { await waitFor('the windows to come back', async () => { const { im } = await shot(); calc = P.findCalculatorAny(im); light = P.findLightWindow(im); return calc && light; }); }
  catch (e) { if (!(e instanceof WaitTimeout)) throw e; }
  await saveShot('restored');
  if (!calc) fail('the Calculator window did not come back');
  if (!light) fail('no light window (TextEdit/Finder) came back');
  return `Calculator back (${calc.discs} keys seen), a light window ${light.w}x${light.h} at ${light.x},${light.y}`;
}

// ---- the run -------------------------------------------------------------------------------------------------------------------
process.on('SIGINT', () => { cleanup().then(() => process.exit(130)); });
async function cleanup() { await closeBrowser(); if (server) server.kill(); }

log(`site ${path.basename(SITE)} image ${path.basename(IMAGE)} out ${OUT}`);
await step('server', startServer);
await step('boot-1: page running', async () => { await launch(); return bootToRunning(); });
await step('boot-1: dock', toDock);
await step('pointer', pointerSteps);
await step('finder window', openFinder);
await step('window drag (fps)', dragStep);
await step('calculator opens', openCalculator);
await step('calculator 7x6=42', sevenTimesSix);
await step('textedit typed text (Shift)', textEdit);
await step('counters (boot 1)', () => counterStep('boot1'), { always: true });
await step('clean shutdown', () => shutdown());
await step('close browser', async () => { await closeBrowser(); return 'closed; the profile keeps the disk'; });
await step('boot-2: page running', async () => { await launch(); return bootToRunning(); });
await step('boot-2: dock', toDock);
await step('boot-2: windows restored', restored);
await step('boot-2: text survived', async () => {
  const g = await guestText();
  if (!g.by) { note(`text after the reboot not read back (${g.tried})`); if (args.strict || textVerifiedBy !== 'pixels (weak)') fail(`the text is not in the guest after the reboot (${g.tried})`); return 'WEAK: not read back, accepted because boot 1 only had the pixels'; }
  return `"${TEXT}" read back by ${g.by}`;
});
await step('counters (boot 2)', () => counterStep('boot2'), { always: true });
await step('clean shutdown (boot 2)', () => shutdown());
await cleanup();

// ---- the end: baseline, JSON, exit ---------------------------------------------------------------------------------------------
result.finished = new Date().toISOString();
result.totalS = +((Date.now() - t0) / 1000).toFixed(1);
const crashTotals = {};
for (const k of ['boot1', 'boot2']) for (const [n, v] of Object.entries(result.counters[k]?.crashesByProcess ?? {})) crashTotals[n] = (crashTotals[n] ?? 0) + v;
result.crashesByProcess = crashTotals;
const problems = [];
if (args.baseline) {
  const bf = path.resolve(args.baseline);
  const cur = { steps: Object.fromEntries(result.steps.filter((s) => s.status === 'pass').map((s) => [s.name, s.ms])), crashes: crashTotals };
  if (args['update-baseline']) {
    if (result.steps.some((s) => s.status !== 'pass')) problems.push('--update-baseline: not written, a step failed');
    else { fs.writeFileSync(bf, JSON.stringify({ updated: result.finished, ...cur }, null, 2) + '\n'); log(`baseline written to ${bf}`); }
  } else if (fs.existsSync(bf)) {
    const base = JSON.parse(fs.readFileSync(bf, 'utf8'));
    result.baseline = { file: bf, slower: [], newCrashes: [] };
    for (const s of result.steps) {
      const b = base.steps?.[s.name]; if (!b || s.status !== 'pass') continue;
      if (s.ms > 1.5 * b && !(s.ms < 2000 && b < 2000)) { result.baseline.slower.push({ step: s.name, ms: s.ms, baselineMs: b, ratio: +(s.ms / b).toFixed(2) }); problems.push(`${s.name}: ${(s.ms / 1000).toFixed(1)} s is ${(s.ms / b).toFixed(2)}x its baseline ${(b / 1000).toFixed(1)} s`); }
    }
    for (const [n, v] of Object.entries(crashTotals)) if (v > (base.crashes?.[n] ?? 0)) { result.baseline.newCrashes.push({ process: n, count: v, baseline: base.crashes?.[n] ?? 0 }); problems.push(`crashes of ${n}: ${v}, baseline ${base.crashes?.[n] ?? 0}`); }
  } else problems.push(`baseline ${bf} does not exist (use --update-baseline to write it)`);
} else if (Object.keys(crashTotals).length) problems.push(`crash lines: ${Object.entries(crashTotals).map(([k, v]) => `${k} x${v}`).join(', ')} (use --baseline to accept known ones)`);
result.problems = problems;
result.ok = !result.steps.some((s) => s.status !== 'pass') && problems.length === 0;
fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(result, null, 2) + '\n');
console.log('\n' + result.steps.map((s) => `${s.status.toUpperCase().padEnd(4)} ${(s.ms / 1000).toFixed(1).padStart(8)}s  ${s.name}${s.status === 'fail' ? '  -> ' + s.detail : ''}`).join('\n'));
for (const p of problems) console.log(`PROBLEM ${p}`);
console.log(`${result.ok ? 'OK' : 'FAILED'} in ${result.totalS}s, results in ${OUT}/result.json`);
process.exit(result.ok ? 0 : 1);
