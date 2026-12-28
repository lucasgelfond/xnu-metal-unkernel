// The page's engine: start the kernel Worker, feed it a disk image or a guest, carry the console, the display and
// the input. No DOM of its own: the front-end (web/ui, Svelte) hands it its elements and listens to its events.
//   const xnu = startXnu({ screen, term, emit, mode })
//     screen:  the display canvas (#screen; ?gpu=1 puts #gpuscreen right after it)
//     term:    an xterm.js Terminal, already opened (or null: the output only reaches emit('out'))
//     emit(kind, data): 'status' { text, phase?, progress? }, 'phase' { phase }, 'state' { state },
//              'out' { text }, 'frame' { n, content }, 'gpuFrame' { n }, 'mode' { mode, prep }, 'source' { kind, name }
//     mode():  'single' | 'multi' | 'auto' for the next disk boot (the page's choice; ?multiuser=1 / ?single=1 / ?auto=1 win)
//   returns { boot, bootFile(file), bootUrl(url), bootOpfs(), bootGuest(name), reboot(), stop(), clear(), autostart() }
// A Mach-O (magic cf fa ed fe) boots as the RAM-disk init; anything else is a disk image (read on demand,
// web/lazydisk.ts, root on wd0).
// ?snapshot=1: the machine can be saved (xnu.saveMachine()); ?resume=1: resume the saved machine (the same disk picked) instead of booting.
// Query: ?kernel=URL&kwemu=URL (default build/xnu.wasm, build/kwemu.wasm; web/compat.ts plan), ?guest=NAME (boot
// guests/NAME without picking a file), ?disk=opfs (boot the image already in OPFS), ?disk=URL (an image on a server
// that answers Range requests), ?cpus=N (a kernel built for several CPUs: ?kernel=build/shared/xnu.wasm&kwemu=build/shared/kwemu.wasm), ?net=1 (a network through the dev server's Wisp proxy; ?wisp=wss://... names
// another), and any XNU_* knob (XNU_TIMEOUT, XNU_BOOTARGS, ...).
// The guest's display (worker 'fb' frames, RGBA) is drawn on the screen canvas; with it focused, keys, the pointer,
// buttons and the wheel go to the guest as 16-byte records in a SharedArrayBuffer ring (the kernel's HID keyboard and
// pointer, port/hid-wasm/XNUWasmHIDDevice.cpp -> Apple's HID stack).
// window.xnu: { state, phase, ready, output, result, stats, error, type(text), frames, screenStats(), diskStats(),
// gpuStats(), pendingEvents(), compat, term } for tests (tests/browser). Keyboard: the terminal's input goes to a
// SharedArrayBuffer ring to the Worker (needs cross-origin isolation, web/serve.ts).
import { HID, modifiers } from './keymap.ts';
import { domPlanes } from './planes.ts';
import { probePage, plan, probeInWorker, desktopBoot, gpuBlocker } from './compat.ts';

const q = new URLSearchParams(location.search);
const env: Record<string, string> = { XNU_TIMEOUT: '0', ...Object.fromEntries([...q].filter(([k]) => k.startsWith('XNU_'))) };   // interactive: no time limit
// ?aot=1 / ?aot=0: whole-function compile of guest code in the background, with a cache that persists between visits (host/aot.ts; needs a kwemu
// with it, patches/kwemu 0025). On by default in multi-user boots (web/worker.ts); ?aot=0 forces it off.
if (q.has('aot') && !('XNU_AOT' in env)) env.XNU_AOT = q.get('aot') === '1' ? '1' : '0';
// Boot mode of a disk: the page's choice (single-user by default: a root shell in seconds, no daemons; multi-user:
// launchd and the daemons, minutes today, a console shell "xnu-wasm# " at the end); ?multiuser=1, ?single=1 or
// ?auto=1 (whatever the image is ready for: an image from the current make-disk.sh boots multi-user) override it.
// Multi-user on an older image: boot single-user, type web/multiuser-prep.sh, exit -> launchd goes on to multi-user.
export const queryMode = q.has('multiuser') ? 'multi' : q.has('auto') ? 'auto' : q.has('single') ? 'single' : null;
// a shell prompt at the end of the output: single-user's bash ("localhost:/ root# "), the multi-user console shell
// ("xnu-wasm# "), sh. Not a bare "$ ": single-user's banner prints "$ /sbin/mount -uw /" and may arrive cut there.
const PROMPT = /(?:(?:root|I have no name!)# |xnu-wasm# |sh-[\d.]+# )$/;

export function startXnu(ui) {
  const emit = ui.emit || (() => {});
  const screen = ui.screen, term = ui.term || null;
  const screenCtx = screen.getContext('2d', { alpha: false });
  const xnu: Record<string, any> = window.xnu = { state: 'idle', phase: 'idle', ready: false, output: '', result: null, stats: null, error: null, frames: 0 };
  xnu.term = term;
  const setStatus = (text, extra = {}) => { xnu.status = text; emit('status', { text, ...extra }); };
  const setPhase = (phase) => { if (xnu.phase !== phase) { xnu.phase = phase; emit('phase', { phase }); } };
  const setState = (state) => { xnu.state = state; emit('state', { state }); };

  let prepPending = false, prepLines = [], prepSince = 0;
  // one line per prompt (bash's line editor drops input typed far ahead)
  function prepNext() {
    const tail = xnu.output.slice(prepSince);
    if (!prepLines.length || !/(?:(?:root|I have no name!)# |\n> )$/.test(tail)) return;
    prepSince = xnu.output.length;
    xnu.type(prepLines.shift() + '\n');
  }

  // the display: the kernel's display stand-in paints eight colour bars at boot (port/iokit-wasm/XNUWasmDisplay.cpp
  // fb_pattern); a frame that differs from the first one is the guest's own picture ('frame' content: true)
  let firstSig = null;
  const signature = (px, w, h) => {
    const d = new Uint32Array(px.buffer, px.byteOffset, (w * h) | 0);
    let s = 0;
    for (let i = 0; i < d.length; i += 4099) s = (Math.imul(s, 31) + d[i]) | 0;
    return s;
  };
  function drawFrame(m) {
    if (screen.width !== m.width || screen.height !== m.height) { screen.width = m.width; screen.height = m.height; }
    const px = new Uint8ClampedArray(m.rgba);
    screenCtx.putImageData(new ImageData(px, m.width, m.height), 0, 0);
    xnu.frames++;
    const sig = signature(px, m.width, m.height);
    if (firstSig === null) firstSig = sig;
    if (sig !== firstSig) xnu.screenContent = true;
    emit('frame', { n: xnu.frames, content: !!xnu.screenContent });
  }
  // tests: how much of the screen is not black, and how many distinct colours (sampled)
  xnu.screenStats = () => {
    if (!screen.width) return { width: 0, height: 0, lit: 0, colors: 0 };
    const d = screenCtx.getImageData(0, 0, screen.width, screen.height).data;
    let lit = 0, n = 0;
    const colors = new Set();
    for (let i = 0; i < d.length; i += 4 * 97) { n++; if (d[i] | d[i + 1] | d[i + 2]) lit++; colors.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]); }
    return { width: screen.width, height: screen.height, lit: lit / n, colors: colors.size };
  };
  let worker = null;
  let gpuScreen = null;   // ?gpu=1: #gpuscreen (boot())
  // the planes above the scanout (the cursor); xnu.planes(): where they are and how often they changed
  const planes = domPlanes(screen);
  xnu.planes = () => ({ ...planes.stats, planes: planes.state() });

  // keyboard ring: Int32 [0] write index, [1] read index, then the bytes
  const RING = 1 << 16;
  const ring = self.crossOriginIsolated ? new SharedArrayBuffer(8 + RING) : null;
  const ringIdx = ring && new Int32Array(ring, 0, 2), ringBytes = ring && new Uint8Array(ring, 8);
  function send(bytes) {
    if (!ring) return;
    for (const b of bytes) {
      const w = Atomics.load(ringIdx, 0);
      if (w - Atomics.load(ringIdx, 1) >= RING) return;   // full: drop
      ringBytes[w % RING] = b;
      Atomics.store(ringIdx, 0, w + 1);
    }
    Atomics.notify(ringIdx, 0);   // wake an idle kernel (worker.ts sleep)
  }
  xnu.type = (text) => send(new TextEncoder().encode(text));
  // the host GPU's counters (?gpu=1; host/gpu.ts stats: batches, commands, draws, ms, waitMs, ...; frames: { fps, fps10, longestGapMs,
  // presents, drawn, overwritten }, host/framerate.ts), or null
  const gpuWaiters = [];
  // the disk's counters when read on demand (web/lazydisk.ts) and kwemu's JIT (compiles, ms); the Worker updates them when the kernel idles
  const diskStats = self.crossOriginIsolated ? new SharedArrayBuffer(128) : null;
  const DISK_STATS2 = ['readMs', 'readBytes', 'baseReads', 'baseMs', 'cacheFills', 'cacheGranHits', 'cacheFillBytes', 'writeMs'];   // slots 8-15 (web/worker.ts)
  xnu.diskStats = () => {
    if (!diskStats) return null;
    const v = new Float64Array(diskStats);
    return Object.fromEntries(['reads', 'inflates', 'inflatedBytes', 'cacheHits', 'overlayBlocks', 'fetchedBytes', 'jitCompiles', 'jitMs', ...DISK_STATS2].map((k, i) => [k, v[i]]));
  };
  // the frame rate over the screen: ?fps=1 or xnu.showFps(); off by default
  let fpsBox = null, fpsTimer = null;
  xnu.showFps = (on = true) => {
    clearInterval(fpsTimer); fpsTimer = null; fpsBox?.remove(); fpsBox = null;
    if (!on) return;
    fpsBox = document.createElement('div');
    fpsBox.id = 'fps';
    fpsBox.style.cssText = 'position:fixed;top:8px;right:8px;z-index:1000;padding:4px 8px;font:12px/1.4 ui-monospace,monospace;color:#fff;background:rgba(0,0,0,.7);border-radius:4px;pointer-events:none';
    fpsBox.textContent = '- fps';
    document.body.append(fpsBox);
    fpsTimer = setInterval(async () => {
      const f = (await xnu.gpuStats())?.frames;
      if (fpsBox) fpsBox.textContent = f ? `${f.fps} fps · ${f.fps10} over 10 s · longest gap ${f.longestGapMs} ms · ${f.drawn} frames` : 'no host GPU';
    }, 500);
  };
  if (q.get('fps') === '1') xnu.showFps();
  // Save the running machine into OPFS (web/snapshot.ts): resolves to the Worker's answer { ok, ms, bytes, ... }. The page must have
  // been opened with ?snapshot=1 (or ?resume=1) and a disk picked as a file. ?resume=1 resumes it after a reload: the same disk must be picked.
  const snapWaiters = [];
  const resumeWanted = q.get('resume') === '1';
  xnu.saveMachine = () => new Promise((res) => { if (!worker) return res({ ok: false, error: 'no machine is running' }); snapWaiters.push(res); worker.postMessage({ type: 'snapshot' }); });
  xnu.gpuStats = () => new Promise((res) => { if (!worker) return res(null); gpuWaiters.push(res); worker.postMessage({ type: 'gpuStats' }); });

  // GUI events ring: Int32 [0] write index, [1] read index (records), then records of
  // u8 type, u8 modifiers, u16 code, i32 x, i32 y, i32 0 (port/hid-wasm/XNUWasmHIDDevice.cpp)
  const EV_CAP = 4096;
  const evRing = self.crossOriginIsolated ? new SharedArrayBuffer(8 + 16 * EV_CAP) : null;
  const evIdx = evRing && new Int32Array(evRing, 0, 2), evView = evRing && new DataView(evRing, 8);
  function sendEvent(type, mods, code, x = 0, y = 0) {
    if (!evRing) return;
    const w = Atomics.load(evIdx, 0);
    if (w - Atomics.load(evIdx, 1) >= EV_CAP) return;   // full: drop
    const o = (w % EV_CAP) * 16;
    evView.setUint8(o, type); evView.setUint8(o + 1, mods); evView.setUint16(o + 2, code, true);
    evView.setInt32(o + 4, x | 0, true); evView.setInt32(o + 8, y | 0, true); evView.setInt32(o + 12, 0, true);
    Atomics.store(evIdx, 0, w + 1);
    if (ringIdx) Atomics.notify(ringIdx, 0);   // wake an idle kernel (it sleeps on the keyboard ring)
  }
  // tests: the records not yet taken by the guest, decoded
  xnu.pendingEvents = () => {
    if (!evRing) return [];
    const out = [];
    for (let i = Atomics.load(evIdx, 1); i < Atomics.load(evIdx, 0); i++) {
      const o = (i % EV_CAP) * 16;
      out.push([evView.getUint8(o), evView.getUint8(o + 1), evView.getUint16(o + 2, true), evView.getInt32(o + 4, true), evView.getInt32(o + 8, true)]);
    }
    return out;
  };
  if (term) term.onData((d) => xnu.type(d));

  // pointer position in display pixels (the canvas is scaled to the page)
  const screenPoint = (e) => {
    const r = screen.getBoundingClientRect();
    return [Math.round((e.clientX - r.left) * screen.width / r.width), Math.round((e.clientY - r.top) * screen.height / r.height)];
  };
  screen.addEventListener('keydown', (e) => {
    const usage = HID[e.code];
    if (usage === undefined) return;
    e.preventDefault();
    if (!e.repeat) sendEvent(1, modifiers(e), usage);   // the guest's HID stack repeats held keys itself
  });
  screen.addEventListener('keyup', (e) => {
    const usage = HID[e.code];
    if (usage === undefined) return;
    e.preventDefault();
    sendEvent(2, modifiers(e), usage);
  });
  screen.addEventListener('pointermove', (e) => { const [x, y] = screenPoint(e); planes.pointer(x, y); sendEvent(3, modifiers(e), 0, x, y); });
  // JS buttons 0 left, 1 middle, 2 right -> 0 left, 1 right, 2 middle (HID buttons 1, 2, 3)
  const BTN = [0, 2, 1, 3, 4];
  screen.addEventListener('pointerdown', (e) => {
    screen.focus({ preventScroll: true }); screen.setPointerCapture?.(e.pointerId);
    const [x, y] = screenPoint(e); planes.pointer(x, y); sendEvent(3, modifiers(e), 0, x, y); sendEvent(4, modifiers(e), BTN[e.button] ?? e.button);
    e.preventDefault();
  });
  screen.addEventListener('pointerup', (e) => { sendEvent(5, modifiers(e), BTN[e.button] ?? e.button); e.preventDefault(); });
  screen.addEventListener('contextmenu', (e) => e.preventDefault());
  screen.addEventListener('wheel', (e) => {
    const k = e.deltaMode === 1 ? 100 : e.deltaMode === 2 ? 3000 : 100 / 16;   // lines * 100 (a line ~ 16 px)
    sendEvent(6, modifiers(e), 0, e.deltaX * k, e.deltaY * k);
    e.preventDefault();
  }, { passive: false });

  // what this browser can do (web/compat.ts): the kernel build (w64, or w32
  // where memory64 is missing), blockers, and the Worker-side probe (once)
  const page = probePage();
  let capsProbe = null;
  xnu.compat = { page };
  let lastMsg = null;
  async function boot(msg) {
    lastMsg = msg;
    const pl = plan(q, env, page);
    xnu.compat.plan = pl;
    xnu.ready = false; xnu.screenContent = false; firstSig = null;
    if (pl.blockers.length && !q.has('force')) {
      Object.assign(xnu, { error: pl.blockers.join('; ') });
      setState('error'); setPhase('error');
      setStatus(`This browser can't run xnu-metal-unkernel: ${pl.blockers.join('; ')}`);
      return;
    }
    setState('running'); setPhase('browser');
    setStatus('Checking this browser', { phase: 'browser' });
    // a desktop needs WebGPU: stop before anything is downloaded, say what is missing (?force: boot anyway)
    // Run the GPU and (when explicitly asked via ?probe=memory) capability Worker probes concurrently.
    // Normal boots run probeWorker() inside worker.ts in parallel with kernel fetch/compile instead of spawning a throwaway Worker first.
    const wantGpuProbe = desktopBoot(q) && !q.has('force');
    const wantProbe = q.get('probe') !== '0';
    const wantMemProbe = q.get('probe') === 'memory';
    const gpuProbeP = wantGpuProbe ? probeInWorker({ gpu: true }) : null;
    const memProbeP = wantMemProbe ? (capsProbe ??= probeInWorker({ memory: true })) : null;
    if (gpuProbeP) {
      xnu.compat.gpu = await gpuProbeP;
      const no = gpuBlocker(xnu.compat.gpu);
      if (no) {
        worker?.terminate(); worker = null;
        Object.assign(xnu, { error: no });
        setState('error'); setPhase('error');
        setStatus(no, { phase: 'error' });
        return;
      }
    }
    xnu.compat.caps = memProbeP ? await memProbeP : (capsProbe || {});
    if (diskStats) new Float64Array(diskStats).fill(0);
    const mode = queryMode || ui.mode?.() || 'single';
    msg = { ...msg, diskStats, compat: page, caps: xnu.compat.caps, needProbe: wantProbe && !Object.keys(xnu.compat.caps).length,
      fallback: pl.fallback && { ...pl.fallback, kernelUrl: new URL(pl.fallback.kernelUrl, location.href).href, kwemuUrl: new URL(pl.fallback.kwemuUrl, location.href).href } };
    if (q.has('snapshot') || resumeWanted || msg.resume || (msg.diskFile && mode === 'multi' && !msg.ramdisk)) env.XNU_YIELD = '1';   // the kernel's loop must yield for a save request to arrive (web/worker.ts)
    worker?.terminate();
    prepPending = false; prepLines = [];
    term?.reset(); xnu.output = ''; xnu.result = xnu.stats = xnu.error = null; xnu.frames = 0;
    // the Worker module next to this one (this module's own URL: the page itself may be built elsewhere)
    worker = new Worker(new URL('worker.ts', import.meta.url), { type: 'module' });
    // ?gpu=1: a canvas the Worker's WebGPU presents the guest's GPU-rendered frames on (one per Worker: a transfer is final)
    gpuScreen?.remove(); gpuScreen = null; xnu.gpuFrames = 0;
    let gpuCanvas = null;
    if (q.get('gpu') === '1' && HTMLCanvasElement.prototype.transferControlToOffscreen) {
      gpuScreen = document.createElement('canvas'); gpuScreen.id = 'gpuscreen'; gpuScreen.hidden = true;
      gpuScreen.width = 1024; gpuScreen.height = 768;
      screen.after(gpuScreen);
      gpuCanvas = gpuScreen.transferControlToOffscreen();
    }
    planes.reset(); planes.attach(gpuScreen ?? screen);
    worker.onmessage = ({ data: m }) => {
      if (m.type === 'out') {
        xnu.output += m.text;
        if (prepPending && /(?:root|I have no name!)# /.test(xnu.output)) {
          prepPending = false;
          setStatus('Single-user: preparing the image for the full boot', { phase: 'boot' });
          fetch(new URL('multiuser-prep.sh', import.meta.url)).then((r) => r.text()).then((t) => {
            prepLines = [...t.split('\n').filter((l) => l.length), 'exit']; prepSince = 0; prepNext();
          });
        }
        prepNext();
        term?.write(m.text);
        emit('out', { text: m.text });
        if (!xnu.ready && !prepPending && !prepLines.length && PROMPT.test(xnu.output.slice(-64))) {
          xnu.ready = true; setPhase('ready');
          setStatus(xnu.mode === 'multi' ? 'Full boot: the console shell is ready' : 'The shell is ready', { phase: 'ready' });
        }
      } else if (m.type === 'fb') {
        drawFrame(m);
      } else if (m.type === 'plane') {
        planes.message(m);
        if (env.XNU_FB_TRACE) console.log(`[plane] ${JSON.stringify({ ...m, image: m.image && `${m.image.width}x${m.image.height}` })}`);
      } else if (m.type === 'mode') {   // the worker's choice (web/worker.ts)
        prepPending = m.prep;
        xnu.mode = m.mode;
        emit('mode', { mode: m.mode, prep: m.prep });
      } else if (m.type === 'gpuFrame') {   // a frame on #gpuscreen (the Worker's WebGPU canvas)
        if (gpuScreen) gpuScreen.hidden = false;
        if (!screen.width || screen.width !== m.width) { screen.width = m.width; screen.height = m.height; }   // #screen sizes the display
        xnu.gpuFrames++;
        emit('gpuFrame', { n: xnu.gpuFrames });
      } else if (m.type === 'gpuStats') {
        for (const f of gpuWaiters.splice(0)) f(m.stats);
      } else if (m.type === 'snapshot') {   // the answer to xnu.saveMachine()
        xnu.snapshot = m;
        setStatus(m.ok ? `Machine saved: ${(m.bytes / 2 ** 20).toFixed(0)} MiB in browser storage, ${(m.ms / 1000).toFixed(1)} s` : `Machine not saved: ${m.error}`);
        emit('snapshot', m);
        for (const f of snapWaiters.splice(0)) f(m);
      } else if (m.type === 'resume') {   // a ?resume=1 boot: the saved machine is back, or refused (a normal boot follows)
        xnu.resume = m;
        setStatus(m.ok ? `Resumed the saved machine in ${(m.ms / 1000).toFixed(1)} s` : `Not resumed: ${m.why}`);
        emit('resume', m);
        if (m.ok && !xnu.ready) { xnu.ready = true; setPhase('ready'); }   // the machine was at its prompt when saved (the kernel's own resume line follows it)
      } else if (m.type === 'caps') {
        capsProbe = m.caps;
        xnu.compat.caps = m.caps;
      } else if (m.type === 'build') {   // the Worker fell back to another kernel build (web/compat.ts plan)
        xnu.compat.plan = { ...xnu.compat.plan, build: m.build };
      } else if (m.type === 'status') {
        // phases from the Worker's progress (web/worker.ts): kernel download, disk; the boot mode or 'booting' starts the kernel
        const ph = m.progress?.phase || (m.text === 'booting' || /^(single|multi)-user/.test(m.text) ? 'boot' : null);
        if (ph && !xnu.ready) setPhase(ph);
        setStatus(m.text, { phase: ph || xnu.phase, progress: m.progress });
      } else if (m.type === 'done') {
        Object.assign(xnu, { result: m.result, stats: m.stats });
        setState('done'); setPhase('done');
        const s = m.stats;
        // a guest that shut down or restarted itself (kernel.mjs GuestHalt): say so, not a plain end
        const ended = /^guest (shut down|restarted|halted)/.test(String(m.result)) ? `Guest ${String(m.result).replace(/^guest /, '')}` : 'Done';
        setStatus(`${ended} in ${((s.fetchMs + s.diskMs + s.instantiateMs + s.bootMs) / 1000).toFixed(1)} s (boot ${(s.bootMs / 1000).toFixed(1)} s), wasm memory ${s.wasmMemoryMiB} MiB`, { phase: 'done' });
      } else if (m.type === 'error') {
        Object.assign(xnu, { error: m.message });
        setState('error'); setPhase('error');
        setStatus('Error: ' + m.message.split('\n')[0].replace(/^Error: /, ''), { phase: 'error' });
        term?.write('\r\n' + m.message.replace(/\n/g, '\r\n') + '\r\n');
      }
    };
    worker.postMessage({
      type: 'boot',
      kernelUrl: new URL(pl.kernelUrl, location.href).href,
      kwemuUrl: new URL(pl.kwemuUrl, location.href).href,
      env, mode, resume: resumeWanted || !!msg.resume, cpus: pl.cpus, cache: q.get('cache') !== '0', input: ring, events: evRing, gpu: q.get('gpu') === '1' ? { airwgslUrl: q.get('airwgsl') || '/gpu/airwgsl_js.wasm', canvas: gpuCanvas, cacheUrl: q.get('gpucache') } : null, wisp: q.get('net') === '1' ? new URL(q.get('wisp') || '/wisp/', location.href).href.replace(/^http/, 'ws') : (q.get('wisp') || null), ...msg,
    }, gpuCanvas ? [gpuCanvas] : []);
  }

  // the saved machine (web/snapshot.ts peekMachine) if it belongs to this picked file: { bytes, savedAt, mib, cpus } or null. Call before a boot.
  async function peekSnapshot(file) {
    if (!file || !(await navigator.storage?.getDirectory?.().catch(() => null))) return null;
    const p = await (await import('./snapshot.ts')).peekMachine();
    return p && p.diskKey === `${file.name}-${file.size}-${file.lastModified}` ? p : null;
  }
  async function bootFile(file, opts: { resume?: boolean } = {}) {
    const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    const macho = head[0] === 0xcf && head[1] === 0xfa && head[2] === 0xed && head[3] === 0xfe;
    // A disk image is read where it is, on demand (web/lazydisk.ts: a .dmg by its
    // block table, a raw image as is; changes in an OPFS overlay), so nothing is
    // imported first. ?import=1: copy it into OPFS instead (inflated; a raw image
    // byte for byte, refused over 8 GB unless ?raw=1). ?direct=1: the older
    // in-place reader for raw images (web/worker.ts fileDisk; changes in memory).
    const lazy = !macho && q.get('import') !== '1' && q.get('direct') !== '1';
    const direct = !macho && !/\.dmg$/i.test(file.name) && q.get('direct') === '1';
    if (!macho && !lazy && !direct && !/\.dmg$/i.test(file.name) && file.size > 8 * 2 ** 30 && !q.has('raw')) {
      setStatus(`${file.name} is a raw ${(file.size / 2 ** 30).toFixed(0)} GB image: open the .dmg that make-disk.sh made instead (it's compressed; ?raw=1 to force)`);
      return;
    }
    xnu.guest = macho;
    emit('source', { kind: macho ? 'guest' : 'disk', name: file.name, size: file.size });
    if (macho) boot({ ramdisk: await file.arrayBuffer() });
    else boot({ diskFile: file, direct, lazy, ...(opts.resume ? { resume: true } : {}) });
  }
  const bootUrl = (url) => {
    xnu.guest = false;
    emit('source', { kind: 'disk', name: decodeURIComponent(new URL(url, location.href).pathname.split('/').pop()), url });
    return boot({ diskUrl: new URL(url, location.href).href });
  };
  const bootOpfs = () => { xnu.guest = false; emit('source', { kind: 'disk', name: 'the stored disk' }); return boot({ diskName: 'disk.img' }); };
  const bootGuest = (name) => fetch(new URL(`guests/${encodeURIComponent(name)}`, location.href)).then((r) => r.blob()).then((b) => bootFile(new File([b], name)));
  // the last boot again (the same disk or guest; the page's mode now)
  const reboot = () => (lastMsg ? boot((({ resume, ...m }) => m)(lastMsg)) : null);
  const stop = () => { worker?.terminate(); worker = null; setState('idle'); setPhase('idle'); };

  // delete whatever this site keeps in OPFS (disk changes, imported disks)
  async function clear() {
    stop();
    try {
      const dir = await navigator.storage.getDirectory();
      const names = [];
      for await (const [name] of dir.entries()) names.push(name);
      // a Worker just terminated lets go of its file handles a moment later (NoModificationAllowedError until then)
      for (const name of names) for (let i = 0; ; i++) {
        try { await dir.removeEntry(name, { recursive: true }); break; }
        catch (e) { if (i >= 30 || e.name === 'NotFoundError') { if (e.name === 'NotFoundError') break; throw e; } await new Promise((r) => setTimeout(r, 100)); }
      }
      const est = await navigator.storage.estimate?.();
      setStatus(`Cleared ${names.length} stored file${names.length === 1 ? '' : 's'}` + (est ? `; this site now uses ${(est.usage / 2 ** 20).toFixed(0)} MiB` : ''));
    } catch (e) { setStatus('Could not clear storage: ' + e.message); }
  }

  // the query's boot: ?guest=NAME, ?disk=opfs, ?disk=URL
  function autostart() {
    if (q.get('guest')) return bootGuest(q.get('guest'));
    if (q.get('disk') === 'opfs') return bootOpfs();
    if (q.get('disk')) return bootUrl(q.get('disk'));
    return null;
  }
  return { boot, bootFile, bootUrl, bootOpfs, bootGuest, reboot, stop, clear, autostart, peekSnapshot, saveMachine: xnu.saveMachine, xnu };
}
