// Run the linked XNU wasm64 kernel in Node (the fast dev loop; the product is
// the browser host in web/, which shares host/kernel.ts with this CLI).
//   node tools/xnu-node/run.ts xnu.wasm [--boot] [--ramdisk FILE] [--disk FILE]
// Node >= 24 (memory64). kwemu.wasm next to the kernel (or KWEMU_WASM) runs
// user mode.
//   --ramdisk FILE: the root device (with mockfs, a Mach-O run as /sbin/launchd)
//   --disk FILE: the host disk (port/bsd-wasm/wasm_disk.c, root with rd=wd0); a
//     GPT image (hdiutil UDRW/raw) exposes its first HFS+ partition.
//     XNU_DISK_RO=1: read-only.
//   --net: a network (en0, 10.0.2.15/24, gateway 10.0.2.2, DNS 10.0.2.3) over
//     this machine's sockets: unkernel's NetStack (tools/xnu-node/vendor-net.ts
//     generates it into work/vendor).
//   --snapshot-save FILE: when --input runs out (at the prompt after its last
//     line), save the machine to FILE (+ FILE.<id>.disk, a clone of --disk) and exit.
//   --snapshot-load FILE: resume a saved machine instead of booting (its disk is cloned onto --disk
//     first; the first --input line goes out at once). Another kernel, kwemu, host code, machine or a changed
//     disk is refused: then with --boot this is a normal boot (--disk as it is), else exit 2.
//   --snapshot-inplace: with save: the disk is --disk itself; a load resumes on it once (it must be untouched).
//     tools/xnu-node/snapshot.ts says what is kept.
//   --input FILE: console input, one line at a time, each sent once a new
//     prompt appeared in the output since the last line (XNU_PROMPT, a regex,
//     default single-user bash's "root# " / "I have no name!# " or a line ending in "$ "
//     or "# ", or multi-user's console prompt "xnu-wasm# " anywhere: daemons may log
//     right after it); without it a TTY stdin is the
//     console's keyboard (raw).
// Without --boot it only calls a few self-contained kernel routines.
import { PromptTail } from './prompt.ts';
import fs from 'node:fs';
import { Planes } from '../../host/planes.ts';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { createKernel, hfsVolume } from '../../host/kernel.ts';
import { saveSnapshot, saveSnapshotSync, openSnapshot, takeSnapshot, readSnapshotJit, readSnapshotGpu, readSnapshotPlanes, snapshotWriter, savedBytes, hostHash, fileHash, memoryHash } from './snapshot.ts';
import { flowsOf, resetFlows, resumeWaitMs } from '../../host/snapshot.ts';
Error.stackTraceLimit = 64;

const argv = process.argv;
const path = argv[2];
const opt = (name) => { const i = argv.indexOf(name); return i > 0 ? argv[i + 1] : null; };
// the console's output since the last --input line, searched for a prompt (daemons' console logging, multi-user
// launchd's, can push a prompt far back before input is polled): tools/xnu-node/prompt.ts
const tail = new PromptTail(process.env.XNU_PROMPT || '');
const onTail = process.env.XNU_INPUT_ON ? new PromptTail(process.env.XNU_INPUT_ON.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) : null;
const resetTail = (text?: string) => { tail.reset(text); onTail?.reset(text); };
let tailHasPrompt = false, atPrompt = false;   // atPrompt: a machine resumed at its prompt (kernel messages may follow it)
const print = (s) => { process.stdout.write(s); tail.push(s); onTail?.push(s); };

function nodeDisk(file) {
  const ro = !!process.env.XNU_DISK_RO;
  const fd = fs.openSync(file, ro ? 'r' : 'r+');
  return {
    size: fs.fstatSync(fd).size, ro,
    read: (u8, pos) => fs.readSync(fd, u8, 0, u8.length, pos),
    write: (u8, pos) => fs.writeSync(fd, u8, 0, u8.length, pos),
  };
}

const diskFile = opt('--disk'), rdFile = opt('--ramdisk');
const snapSave = opt('--snapshot-save'), snapLoad = opt('--snapshot-load');
const kwPath = process.env.KWEMU_WASM ?? path.replace(/[^/]*$/, 'kwemu.wasm');
const kernelBytes = fs.readFileSync(path), kwemuBytes = fs.existsSync(kwPath) ? fs.readFileSync(kwPath) : null;
const cpus = Number(process.env.XNU_CPUS ?? 0);
const cpuKernelBytes = cpus > 1 ? fs.readFileSync(path.replace(/[^/]*$/, 'xnu-cpu.wasm')) : null;
const cpuKwemuBytes = cpus > 1 ? fs.readFileSync(path.replace(/[^/]*$/, 'kwemu-cpu.wasm')) : null;
// what a saved machine belongs to (only computed when --snapshot-save or --snapshot-load is used: skips ~60 MiB SHA-256 on normal boots, while still stamping the booted code upfront for saves)
const snapStamp = (snapSave || snapLoad) ? {
  kernel: fileHash(kernelBytes), kwemu: kwemuBytes ? fileHash(kwemuBytes) : null, host: hostHash(), dramMiB: Number(process.env.XNU_DRAM_MIB || 1024),
  jit: process.env.XNU_JIT !== '0', net: argv.includes('--net') || !!opt('--wisp'), fb: !!process.env.XNU_FB, gpu: !!process.env.XNU_GPU, cpus,
  // several CPUs: the other CPUs' modules too (a machine saved with another build of them is another machine)
  smpBuild: cpus > 1 ? [cpuKernelBytes, cpuKwemuBytes].map((b) => fileHash(b)).join('+') : null,
  ro: !!process.env.XNU_DISK_RO, seed: process.env.XNU_SEED ?? null,
} : null;
const getSnapStamp = () => snapStamp;
let snap = null;   // a snapshot to resume (openSnapshot)
if (snapLoad) {
  const s: any = openSnapshot(snapLoad, { stamp: getSnapStamp(), diskFile });
  const why = s.refused ?? (BigInt(s.meta.utcNs) > BigInt(Date.now()) * 1000000n ? 'this machine\'s clock is before its save' : null);
  if (why) {
    print(`[run.mjs] snapshot ${snapLoad} refused: ${why}\n`);
    if (!argv.includes('--boot')) process.exit(2);
  } else snap = s;
  if (snap?.meta.disk?.mode === 'clone') takeSnapshot(snap, diskFile);
}
let kRef = null, snapAsked = false;   // the kernel, for the snapshot request from input()

// console input
// the default prompt: at a line start, no escape sequence before it on that line (a readline redraw of a long
// command, ESC[A, prompt, text, is not a new prompt); prompt.ts has the pattern
let input = null;
if (opt('--input')) {
  const lines = fs.readFileSync(opt('--input'), 'utf8').split('\n');
  if (lines.at(-1) === '') lines.pop();
  let pending = [];
  input = () => {
    if (!pending.length) tailHasPrompt = atPrompt || tail.has();
    if (!pending.length && tailHasPrompt) {
      tailHasPrompt = atPrompt = false;
      if (!lines.length && snapAsked) return -1;
      if (!lines.length) {
        snapAsked = true;
        print(`\n[run.mjs] --input done at ${(performance.now() / 1000).toFixed(1)} s\n`);
        // the host GPU's last frame on the display is read back for XNU_FB first (an async GPU read)
        if (!snapSave && gpu?.flushPixels?.()) { gpu.flushPixels().then(() => process.exit(0)); resetTail(); return -1; }
        if (!snapSave) process.exit(0);
        kRef.requestSnapshot((state) => {   // the guest stands still until it returns (a Promise: until that resolves; only the yielding loop waits for one)
          if (state.refused) { print(`[run.mjs] no snapshot: ${state.refused}\n`); process.exit(3); }
          const opts = { diskFile, diskMode: argv.includes('--snapshot-inplace') ? 'inplace' : 'clone', stamp: getSnapStamp(), extra: { flows: flowsOf(net) } };
          const saved = (r) => { print(`[run.mjs] snapshot ${snapSave}: ${(r.raw / 2 ** 20).toFixed(0)} MiB of memory in ${r.runs} runs -> ${(r.packed / 2 ** 20).toFixed(0)} MiB, ${r.ms.toFixed(0)} ms\n`); process.exit(0); };
          const failed = (e) => { print(`[run.mjs] no snapshot: ${e.message}\n`); process.exit(3); };
          if (!state.gpu) { try { saved(saveSnapshotSync(snapSave, state, opts)); } catch (e) { failed(e); } return; }   // (no GPU: the loop may be the synchronous one)
          print(`[run.mjs] host GPU: ${state.gpu.textureCount} textures, ${(state.gpu.textureBytes / 2 ** 20).toFixed(1)} MiB of them; ${JSON.stringify(gpu.census())}\n`);
          return (async () => {
            if (gpu?.showAgain()) { await gpu.flushPixels(); await gpu.idle(); }   // XNU_FB: the frame it is saved with
            saved(await saveSnapshot(snapSave, state, opts));
          })().catch(failed);
        });
        resetTail();   // no further lines: wait for the snapshot at the next fiber switch
        return -1;
      }
      pending = [...Buffer.from(lines.shift() + '\n')]; resetTail();
    }
    return pending.length ? pending.shift() : -1;
  };
} else if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);   // libuv makes the fd non-blocking: readSync throws EAGAIN when empty
  const one = Buffer.alloc(1);
  input = () => {
    try {
      if (fs.readSync(0, one, 0, 1, null) !== 1) return -1;
    } catch { return -1; }
    if (one[0] === 0x1d) process.exit(0);   // Ctrl-] quits
    return one[0];
  };
}
let net = null;
if (opt('--wisp')) {   // --wisp ws://...: the browser's path (a Wisp proxy, e.g. web/serve.ts's /wisp/)
  const vendor = new URL('../../work/vendor/', import.meta.url);
  const { NetStack } = await import(new URL('net.mjs', vendor) as any);
  const { wispBackend } = await import(new URL('net-wisp.mjs', vendor) as any);
  net = new NetStack({ backend: wispBackend(opt('--wisp')), log: (m) => print(m + '\n') });
  process.on('exit', () => process.stdout.write(`[run.mjs] net: ${JSON.stringify(net.stats)}\n`));
} else if (argv.includes('--net')) {
  const vendor = new URL('../../work/vendor/', import.meta.url);
  const { NetStack } = await import(new URL('net.mjs', vendor) as any);
  const { directBackend } = await import(new URL('net-node.mjs', vendor) as any);
  net = new NetStack({ backend: directBackend(), hostLoopback: true, log: (m) => print(m + '\n') });
  process.on('exit', () => process.stdout.write(`[run.mjs] net: ${JSON.stringify(net.stats)}\n`));
}
// XNU_FB=FILE.ppm or FILE.png: the display's frames (port/iokit-wasm/XNUWasmDisplay.cpp; with XNU_GPU also
// those the host GPU shows itself, read back from its texture) at most every XNU_FB_MS (default 1000) ms,
// and the last one at exit. XNU_FB_KEEP=DIR keeps every distinct frame seen, named by order and time of day
// (GPU frames are read back at most every XNU_FB_MS)
let fb = null, fbGpuPixels = null, planes = null;
if (process.env.XNU_FB) {
  const file = process.env.XNU_FB, every = Number(process.env.XNU_FB_MS ?? 1000);
  let last = -1e9, frames = 0, pending = null, kept = 0, lastHash = '';
  const keep = process.env.XNU_FB_KEEP;
  if (keep) fs.mkdirSync(keep, { recursive: true });
  const write = ({ px, w, h, stride }, file = process.env.XNU_FB) => {
    const rgb = Buffer.alloc(w * h * 3);
    for (let y = 0; y < h; y++) for (let x = 0, i = y * stride, o = y * w * 3; x < w; x++, i += 4, o += 3) {
      rgb[o] = px[i + 2]; rgb[o + 1] = px[i + 1]; rgb[o + 2] = px[i];
    }
    if (!/\.png$/i.test(file)) { fs.writeFileSync(file, Buffer.concat([Buffer.from(`P6\n${w} ${h}\n255\n`), rgb])); return; }
    // PNG: 8-bit RGB, filter 0 rows, zlib (node:zlib's deflate and crc32)
    const raw = Buffer.alloc((w * 3 + 1) * h);
    for (let y = 0; y < h; y++) rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);
    const chunk = (type, data) => {
      const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
      const td = Buffer.concat([Buffer.from(type), data]), crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td) >>> 0);
      return Buffer.concat([len, td, crc]);
    };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
    fs.writeFileSync(file, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
      chunk('IDAT', zlib.deflateSync(raw, { level: 3 })), chunk('IEND', Buffer.alloc(0))]));
  };
  const keepFrame = (f, from) => {
    if (!keep) return;
    const k = crypto.createHash('md5').update(f.px).digest('hex');
    if (k === lastHash) return;
    lastHash = k;
    const d = new Date(), t = `${[d.getHours(), d.getMinutes(), d.getSeconds()].map((v) => String(v).padStart(2, '0')).join('')}.${String(d.getMilliseconds()).padStart(3, '0')}`;
    write(f, `${keep}/${String(++kept).padStart(4, '0')}-${t}-${from}.png`);
  };
  // the planes above the scanout (the cursor) go into the files: over a copy of the last scanout, again when one changes (at most
  // every XNU_FB_MS). XNU_FB_TRACE=1 logs each change of a plane
  let scan = null, planeLast = -1e9;
  const shown = () => ({ ...scan, px: planes.visible().length ? planes.compose(scan.px.slice(), scan.w, scan.h, scan.stride) : scan.px });
  planes = new Planes({ log: ((t) => console.log(t)) as any, trace: !!process.env.XNU_FB_TRACE, onChange: () => {
    if (!scan) return;
    if (performance.now() - planeLast < every) { pending = scan; return; }
    planeLast = last = performance.now(); pending = null;
    const f = shown(); keepFrame(f, 'plane'); write(f);
  } });
  fbGpuPixels = (bgra, w, h) => { frames++; scan = { px: bgra, w, h, stride: w * 4 }; const f = shown(); keepFrame(f, 'gpu'); write(f); last = performance.now(); pending = null; };
  fb = (px, w, h, stride) => {
    frames++;
    pending = scan = { px: px.slice(), w, h, stride };
    if (keep) keepFrame(shown(), 'cpu');
    if (performance.now() - last >= every) { write(shown()); pending = null; last = performance.now(); }
  };
  process.on('exit', () => { if (pending) write(shown()); process.stdout.write(`[run.mjs] display: ${frames} frames -> ${file}; planes ${JSON.stringify(planes.stats)}\n`); });
}
// XNU_INPUT_EVENTS=FILE: GUI input events for the guest (port/hid-wasm/XNUWasmHIDDevice.cpp),
// one per line "type flags code x y" (web/main.ts's record; keys are HID usages),
// handed out after XNU_INPUT_AFTER_MS (default 0) of run time; a line "wait MS"
// holds the rest back for MS more; XNU_INPUT_ON=TEXT waits for TEXT on the console first
let events = null;
if (process.env.XNU_INPUT_EVENTS) {
  const recs: (number[] & { until?: number })[] = fs.readFileSync(process.env.XNU_INPUT_EVENTS, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    .map((l) => l.split(/\s+/).map(Number));
  const after = Date.now() + Number(process.env.XNU_INPUT_AFTER_MS || 0);
  // XNU_INPUT_ON=TEXT: hold the events until the console has printed TEXT (a probe's "ready" line)
  const on = process.env.XNU_INPUT_ON;
  events = (u8, max) => {
    if (Date.now() < after || (on && !onTail.has())) return 0;
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let n = 0;
    for (; n < max && recs.length; n++) {
      if (Number.isNaN(recs[0][0])) {   // "wait MS"
        if (!recs[0].until) { recs[0].until = Date.now() + recs[0][1]; }
        if (Date.now() < recs[0].until) break;
        recs.shift(); n--; continue;
      }
      const [type, flags, code, x, y] = recs.shift();
      dv.setUint8(n * 16, type); dv.setUint8(n * 16 + 1, flags); dv.setUint16(n * 16 + 2, code, true);
      dv.setInt32(n * 16 + 4, x, true); dv.setInt32(n * 16 + 8, y, true); dv.setInt32(n * 16 + 12, 0, true);
    }
    return n;
  };
}
// XNU_GPU=1: the host GPU for the guest's Metal (host/gpu.ts, port/iokit-wasm/XNUWasmGPU.cpp): WebGPU
// from Dawn's `webgpu` npm package (XNU_WEBGPU_PKG: its node_modules dir, default work/gpu-node/node_modules)
// and the AIR -> WGSL translator (XNU_AIRWGSL: gpu/metal2webgpu/airwgsl-js built for wasm32)
let gpu = null, kMem = null;
if (process.env.XNU_GPU) {
  const { createRequire } = await import('node:module');
  const pkg = process.env.XNU_WEBGPU_PKG ?? new URL('../../work/gpu-node/node_modules/', import.meta.url).pathname;
  const { create, globals } = createRequire(pkg.replace(/\/?$/, '/'))('webgpu');
  Object.assign(globalThis, globals);
  const awPath = process.env.XNU_AIRWGSL ?? new URL('../../work/m2w/target-js/wasm32-unknown-unknown/release/airwgsl_js.wasm', import.meta.url).pathname;
  const { createGpu, nodeShaderCache } = await import('../../host/gpu.ts');
  // XNU_GPU_CACHE: the shader-translation cache directory (default work/gpu-cache; 0: none)
  const cacheDir = process.env.XNU_GPU_CACHE ?? new URL('../../work/gpu-cache', import.meta.url).pathname;
  gpu = await createGpu({ gpu: create([]), memory: () => kMem.buffer, airwgsl: fs.existsSync(awPath) ? fs.readFileSync(awPath) : null,
    log: ((m) => print(m + '\n')) as any, env: process.env, onPixels: fbGpuPixels, pixelsMs: Number(process.env.XNU_FB_MS ?? 1000),
    cache: cacheDir !== '0' ? nodeShaderCache(fs, cacheDir) : null });
  process.on('exit', () => process.stdout.write(`${gpu.report()}\n[run.mjs] gpu census: ${JSON.stringify(gpu.census())}\n[run.mjs] frames: ${JSON.stringify(gpu.frameRate())}\n[run.mjs] drops: ${JSON.stringify(gpu.drops())}\n[run.mjs] gpu: ${JSON.stringify(gpu.stats)}\n`));
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));   // the report when a script ends the run
  // XNU_FPS=SECONDS: the display's frames per second that often, while frames come (host/framerate.ts)
  if (process.env.XNU_FPS) {
    let drawn = -1;
    setInterval(() => { const f = gpu.frameRate(); if (f.drawn !== drawn) { drawn = f.drawn; process.stdout.write(`\n[gpu] frames at ${new Date().toTimeString().slice(0, 8)}: ${JSON.stringify(f)}\n`); } }, Number(process.env.XNU_FPS) * 1000).unref();
  }
  // per process, each minute something changed
  let said = '';
  setInterval(() => { const r = gpu.report(); if (r !== said) { said = r; process.stdout.write(`\n[gpu] at ${new Date().toTimeString().slice(0, 8)}\n${r}\n`); } }, 60_000).unref();
}
// XNU_CPUS=N: several CPUs (docs/smp-plan-2.md): a kernel built with XNU_SMP=1 on a shared memory, xnu-cpu.wasm and kwemu-cpu.wasm next to it
const smp = cpus ? { cpu: 0, ncpus: cpus, fuzz: process.env.XNU_SMP_FUZZ, fault: process.env.XNU_SMP_FAULT, others: cpus < 2 ? null : { kernel: cpuKernelBytes, kwemu: cpuKwemuBytes, env: { ...process.env } } } : null;
const makeKernel = () => createKernel({
  smp,
  kernel: kernelBytes,
  kwemu: kwemuBytes,
  ramdisk: rdFile ? fs.readFileSync(rdFile) : null,
  disk: diskFile ? hfsVolume(nodeDisk(diskFile), diskFile, print) : null,
  env: process.env,
  print,
  input,
  net,
  sleep: ((w) => (ms) => Atomics.wait(w, 0, 0, ms))(new Int32Array(new SharedArrayBuffer(4))),   // idle in real time
  fb, planes,
  events,
  gpu,
});
let k = await makeKernel();
if (snap) {
  const t0 = performance.now();
  const jit = process.env.XNU_SNAPSHOT_JIT === '0' ? null : readSnapshotJit(snap);   // XNU_SNAPSHOT_JIT=0: start the JIT cold
  try {
    k.restore(snap.meta, snapshotWriter(snap), jit);
    // XNU_SNAPSHOT_CHECK=1 (tests): frozen again before it runs, all of it: memory (every page, also the zero ones), registers, JIT modules
    if (process.env.XNU_SNAPSHOT_CHECK) {
      const a = k.capture(BigInt(snap.meta.to), false, true), was = snap.meta.sysregs, is = a.meta.sysregs;
      const diff = [memoryHash(a.memory) !== snap.meta.memSha && 'memory', a.meta.memBytes !== snap.meta.memBytes && 'size', a.meta.to !== snap.meta.to && 'fiber',
        JSON.stringify([was.regs, was.deadline, was.irq]) !== JSON.stringify([is.regs, is.deadline, is.irq]) && 'registers', BigInt(is.counter) < BigInt(was.counter) && 'counter',
        jit && JSON.stringify(a.jit.map(([s, b]) => [s, fileHash(b)])) !== JSON.stringify(jit.map(([s, b]) => [s, fileHash(b)])) && 'JIT modules'].filter(Boolean);
      print(`[run.mjs] frozen again: ${diff.length ? `DIFFERS: ${diff.join(', ')}` : `identical (${snap.meta.memSha.slice(0, 16)})`}\n`);
    }
    const g = readSnapshotGpu(snap);
    if (g) { const t1 = performance.now(); try { await gpu.load(g); } finally { g.close(); } snap.gpuMs = performance.now() - t1; }
    const pl = readSnapshotPlanes(snap);
    if (pl) planes?.load(pl);
    snap.took = performance.now() - t0; snap.blocks = jit?.length ?? 0;
  } catch (e) {
    print(`[run.mjs] snapshot ${snapLoad} refused: ${e.message}\n`);
    if (!argv.includes('--boot')) process.exit(2);
    if (gpu) { print('[run.mjs] with the host GPU: start again for a normal boot\n'); process.exit(4); }   // (its state may be half there)
    snap = null; k = await makeKernel();   // a normal boot, on a memory of its own
  }
}
kRef = k;
kMem = k.memory;
process.on('exit', () => {   // --input exits before the kernel returns: the JIT's counts here too
  const st: any = k.stats;
  k.report?.();   // XNU_KW_STATS
  if (st.jitCompiles || st.jitFailures) process.stdout.write(`[run.mjs] jit: ${st.jitCompiles} blocks compiled (${(st.jitMs).toFixed(0)} ms), ${st.jitFailures} failed\n`);
});
if (snap) {
  const { meta } = snap;
  // the guest's random generators reseed when enough of its clock has passed (host/snapshot.ts RESEED_MS)
  const wait = resumeWaitMs(BigInt(meta.utcNs), BigInt(Date.now()) * 1000000n);
  if (wait && !process.env.XNU_SEED) await new Promise((r) => setTimeout(r, wait));
  if (meta.disk?.mode !== 'clone' && meta.disk) takeSnapshot(snap, diskFile);   // from here on this machine runs: the snapshot is used up
  const flows = net ? resetFlows(net, meta.extra.flows ?? []) : 0;
  print(`[run.mjs] resumed ${snapLoad} (${(savedBytes(meta) / 2 ** 20).toFixed(0)} MiB, ${snap.blocks} JIT blocks) in ${snap.took.toFixed(0)} ms` +
    `${wait ? `, waited ${wait} ms` : ''}${flows ? `, ${flows} connections reset` : ''}\n`);
  atPrompt = true;   // it was saved at one
  kMem = k.memory;
  if (gpu?.showAgain()) print(`[run.mjs] the display shows the frame it was saved with (GPU state in ${snap.gpuMs.toFixed(0)} ms)\n`);
} else {
  k.selfTest();
}
if (argv.includes('--boot') || snap) await k.boot();
