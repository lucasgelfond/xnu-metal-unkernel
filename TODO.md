# TODO: the whole macOS desktop, performant, in the browser

Ultimate goal (owner, 2026-11-30): full macOS 26.6 running in the page at xnu-wasm.lucasgelfond.online
at about 30 fps (measured there, not under Node), in Chrome; a Mac host is enough. Nothing of Apple's
closed software served. Keep production (what the site serves) apart from experiments, and say which a
result is from.

Production (live site) vs experiments, as of 2026-12-01 12:20:
- Live (7f22d0a on kernel bi-d3, redeployed 2026-12-01 07:57 with the guest's random numbers from crypto): Shell and Full boot to a text
  console from a disk image made on the user's Mac. No desktop on the live site.
- Experiments, local preview in Chrome (bi-d17, one CPU, 4 GiB): the desktop with mouse and keyboard; Dock ~2 min, Safari's window 3 min
  after the click, example.com 12 min after Enter, Terminal to a zsh prompt. Frame rate not at 30 fps; slow mainly because of the login storm (load ~100
  at 37 min). Try it: port 8803 (work/try17) with work/isa-warm18.img.
- Experiments, Node only: the desktop on 2 and 4 emulated CPUs (branch smp), machine snapshots (text, single-user), ahead-of-time compile prototype.
- Graphics decision (owner, 2026-11-30): WebGPU only. No WebGPU: the page says so and stops (no software
  rendering). The software path (xnulinux's Metal front-end over metal2vulkan + lavapipe, in the guest) is
  parked, not deleted: docs/metal-device.md, tools/xnu-gpu, patches/xnulinux/0001, the shader-cache and
  GALLIVM_PERF=nopt measurements. Shared by both: xnulinux's Metal front-end (the XnuCpuMetal plugin,
  patches/xnulinux/0002), which the fast path keeps, with our host backend in place of metal2vulkan.
- Built, not deployed: patch 0106, the machine facts, the IOSurface fixes, kwemu 0007-0009.

Goal (owner): `curl -fsSL https://xnu-wasm.lucasgelfond.online/make-disk.sh | bash`, drop
the .dmg on the page, and get standard macOS: its windows on screen, keyboard and mouse
working, and any Mac program runnable (Terminal, Ghostty, Chrome, Docker/Postgres...),
fast enough to use. Prefer off-the-shelf pieces (Apple's own user space, xnulinux,
metal2vulkan/lavapipe, wgpu/AirWgsl...) and few code changes; build what is missing.
History and how-tos: agent-log.md (read its last sections first).

## Works today
- make-disk.sh (cli/dev/full) -> .dmg; single-user and multi-user boot in Node and Chrome.
- Multi-user: logd, securityd, opendirectoryd membership (`id`, uid->uuid), XPC peers,
  networksetup; ~55+ daemons. Single-user: full networking (DNS by dig, HTTPS, downloads).
- Postgres 19 in the guest (tests/macos `postgres`, opt-in).
- GUI building blocks: display (IOMobileFramebuffer), IOSurfaceRoot, IOHIDSystem stand-in,
  IOAccelerator + /Library/GPUBundles/XnuCpuMetal.bundle (metal2vulkan + lavapipe):
  MTLCreateSystemDefaultDevice() works in the guest (blit/render/compute probe).
- The guest framebuffer on a page canvas (web/worker.mjs, tests/browser/fb.spec.mjs).
- run.mjs --snapshot-save/--snapshot-load: resume a booted machine in ~1 s.
- Host metal2webgpu prototype (gpu/metal2webgpu, docs/metal2webgpu.md): SkyLight's real
  shaders via AirWgsl (AGPL: owner's call) -> WGSL -> wgpu replay.
- Debugging: crash lines with backtraces, -disable_aslr + work/bin/cache-sym, user trace
  with syscall results, inject-lines.sh, OS_ACTIVITY_DT_MODE plist trick, `log stream`.

## 00. Speed work: where to pick up (paused by the owner 2026-12-04 21:10)
All agents and their jobs were stopped at the pause, and nothing of ours is running. The owner's dev servers on 8100/8101 were left alone, and nothing is pushed.
Owner priorities, in order:
1. Make the compiled-code cache much bigger, or make it hit more often.
2. Cut kernel big-lock time.
3. Native providers for hot library functions.
4. Dead or slow background services.
The owner also asked for a bigger wasm memory maximum and for guest RAM scaled to the device.

How to measure:
- Iterate with tools/bench/quick.sh (docs/quick-bench.md): about 65 s per run, an A/B at n=3 in about 8 min, noise 2.2-2.8 %, and 1 vs 4 CPUs = 2.48x. It does not cover the desktop (multi-user, WindowServer), so finalists still get a Chrome A/B at n=2 per arm.
- The machine lock is tools/bench/lock.sh. Keep ONE queue entry per agent. Since 2026-12-04, a TERM stops `run` at once and frees the lock.
- Host noise: the host's mediaanalysisd (Photos analysis) used about 90 % of a core on 12-04 evening, and spreads rose to 4-10 %.

Workstreams (branch, state, next step):
- [ ] **Compiled-code cache / JIT** (branch jit-steps 5a9dd7f, worktree work/jit-tree; patches 0040 and 0041 there; main keeps 0026-0028 in patches/kwemu/pending/).
  - Validation epoch (0026/0027 plus the 0040 fix): tests are green. Exact replay is -5 / -6 / -11 % ns per instruction (q9 / ws / l3). This one is ready to move up into patches/kwemu/ after a quick.sh confirmation.
  - Block table (0041; ghost heat, 2/4 ways, 2x blocks, ring size; build options, all off): ghost heat cut TextEdit decodes by 20 %, but the interpreted share stayed at about 39 %. The TENURED RING bounds the compiled set, not the table. Ghost runs had 15 coreaudiod crashes (n=1, unexplained).
  - Next, in order:
    1. Sweep the ring size, ways and compile threshold. The queued list is in work/jit-out/jobs.txt and driver.sh; results go to sweep.txt.
    2. Try a 16x cache (needs a bigger KW_CPU_MIB).
    3. Find what bounds the ring: V8 table, modules or memory.
    4. Per-function interpreted % for the hot tiny functions (_xzm_free and malloc_tiny, __CF_IS_OBJC, objc_msgSend, CFRetain/Release, pthread mutex); they must stay compiled and chained.
    5. Keep compiled code across boots (OPFS store on aot-steps d3bf4d0).
  - quick.sh is a weak proxy here: it runs only 6-7 % interpreted. Use stats builds of a TextEdit launch, or the trace replay.
  - Steps 2-3 have upper bounds, not builds. Drop the callee guard: -2 to -4 %. Drop the NZCV stores at exits: -1 to -5 %. Both: -4 to -8 %. Steps 4-6 were not started.
- [x] **Kernel big lock: done, no wall-time gain; parked** (branch smp-lock eee983b, worktree work/lock-tree; docs/lock-profile.md on the branch; data in work/lock/).
  - Breakdown, TextEdit launch, 4 CPUs: each CPU waits about 25 % of wall time, as SLEEP (Atomics.wait, about 150 us), not spin. Holds: mach_msg2 30-39 %, GPU host calls under the lock (gpu_submit IOSurface range calls at 4.4 ms each, because the GPU Worker is busy translating shaders) 21 %, surface_cpu 5-14 %, workq 9 %, faults 9-11 %, interrupt exits 7 %, madvise 4-6 %.
  - TLB refills do NOT take the lock (kwemu walks inside kw_run); only real faults (about 3.4 k/s) do.
  - Changes, all off by default: XNU_SMP_PROF=1 profiler; XNU_SMP_SPINS; XNU_SMP_HOST_UNLOCKED=disk_read,disk_write,gpu_submit,surface_cpu with XNU_SMP_GPU_RANGE_UNLOCKED=1; lock-free budget exits (d815d1a).
  - Result: lock wait 25.5 -> 11.3 %, held 56 -> 43 %. Chrome A/B n=2 (A B B A): TextEdit first window 18.1/16.9 vs 17.0/16.9 s, second 10.4-10.5 s, Dock 52.7-57.7 s in every run. quick.sh n=5 for d815d1a: 0.999. Spin 100 k: no change.
  - Conclusion: launches are bound by kwemu CPU work, not by the lock. Not merged. Revisit (finer locks for mach_msg2/vm_fault, a shared-memory GPU range table, trivial-syscall fast paths) only after the JIT work makes the CPUs faster.
- [x] **Native library providers: no wall-time win, not merged** (branch worktree-agent-a3bf8ceebf0a9bc5a 7fc5d0e, kwemu 0029: memmove, memset, bzero, strlen, strcmp, CFHashBytes; XNU_NATIVE_LIBC=0 / XNU_NATIVE_LIBC_OFF=names). They fire heavily (TextEdit runs: 8.2-8.5 GiB moved; 34 M memmove, 29 M bzero, 24 M strlen, 64 M strcmp; 1 % declined; 0 code mismatches; CFHashBytes matches the host's on 1 M cases). Chrome A/B n=2 (A B B A): Dock 55.2 vs 54.2 s, window1 14.65 vs 14.0, window2 8.9 vs 8.9: within spread. quick.sh: no gain. kdebug_enable is 0 in the guest (nothing to fix). These loops are 2.8-4.9 % of instructions and not what limits launches.
- [x] **Dead or slow services: prep v3 on main (fe1d0c2), deployed 2026-12-05.** Disabled plists written once (one perl instead of ~700 plutil runs, which each did ~340 failed lsd lookups), heard and coreaudiod off. Chrome A/B n=2 vs v2: prompt 166 -> 70 s, Dock 195 -> 97 s, TextEdit window 1 18 -> 14 s, guest CPU per launch -55 to -80 %. Verified on a fresh image and on a v2 image (upgrade path): Dock 94 / 89 s, no crashes, Open panel works, afplay fails at once (no hang).
  - Wait audit (xnu 0111, wasm_ipcwait counters, kept on the branch, diagnostic): no stuck service. WindowServer's ~1040 timed-out receives are its polling loop.
  - Left: iconservicesagent, 42-63 s of guest CPU per launch. Its Metal downscale kernels (_outerGorS, _innerGorS, _lanczosDownV/H) are missing from our library, so it scales icons on the CPU. These are the CoreImage stitchable kernels in the GPU item below. secinitd 2-9 s per launch; openAndSavePanelService 27 s by launch 1. No cache found for either.
- [x] **Memory maximum**: 16384 MiB shared max on main (fdc7e63; Chrome accepts it, desktop and TextEdit boot). Guest RAM scales to the device (pickDram, web/compat.mjs). A 4 GiB guest shows no memory pressure (83-84 % free, no compressions or pageouts).
- [ ] **AOT**: dropped for now. One run each: Dock 699 s off vs 658 s on, with no AOT log lines (on may not have been active) and 3 coreaudiod crashes. Branch aot-steps.
- [x] **Deployed 2026-12-05** (build of 1d83bac: prep v2 + v3, 16384 MiB max, rename) at https://xnu-metal-unkernel.lucasgelfond.online and the old xnu-wasm.lucasgelfond.online; the Wisp proxy answers on both (smoke.mjs passes). Not in it: plugin patch 0004 (needs a bundle rebuild).
- [ ] **Running 2026-12-05 (afternoon):**
  - JIT compile cost. The 4-way + ghost + ring 256 K cache cut interpreted 38 -> 27 % but made TextEdit SLOWER in Chrome (n=2: window1 +11 %, window2 +50 %), because compiles went 3-8x up. Next: time compiles directly, then async/batched compiles, no tier-up for tiny modules, cross-boot code cache.
  - iconservicesagent's CoreImage stitchable kernels in the GPU path (branch gpu-stitch).
  - Native libc: verification boot with counters, then A/B.
  - Desktop snapshot in Chrome: ALREADY on main for 1 and 4 CPUs (a0769ee, 1b7eafd; web/snapshot.mjs, host/snapfile.mjs, ?resume=1, xnu.saveMachine(); harness tests/browser/snapshot-chrome.mjs). 4 CPUs on 2026-12-03: save pause 38.6 s, file 955 MiB, resume 7.7 s, desktop on screen 8.4-8.7 s. Now: re-measure on the release kernel with prep v3 and TextEdit kept open (work/snapcycle/base). Then: an untested format-3 rewrite (work/snap-tree, docs/snapshot-speed.md: 256 KiB units, dedupe, parallel compression) for the save and restore times; then UI (auto-save after the first boot, offer resume), since only ?resume=1 exists.
- [ ] **Before any push** (the repo is PUBLIC; 108+ commits unpushed on 2026-12-04):
  - redact /Users/<name> paths in committed logs and scripts (about 20 files, e.g. tools/kwemu-aot/ab/*.out);
  - fix the mistyped Claude-Session id in 86bfbfb and 6f3344c (013DTvNN9BYq should be 013DTvNNcBYq);
  - drop the committed .DS_Store and tools/xnu-link/__pycache__;
  - rescan for Apple bytes.
  The owner decides on the two desktop screenshots in docs/checkpoint-2026-11-30 (Apple icons).

## 0. Where to pick up (paused 2026-12-01 12:20; owner's order: several CPUs first)
The account's weekly limit stopped agents once (10:18; resets Dec 6 13:00 New York). Nothing of ours was running at the pause (ps, 12:20).
0. [ ] MAKE IT FASTER (owner, 2026-12-01, after using the desktop in Chrome on one CPU: "it's sooo slow"). Apps must open in seconds, not minutes.
       Profile of a TextEdit launch on a resumed settled desktop (Node, 1 CPU; docs/perf-profile.md E): WindowServer is 68-74 % of the guest's
       instructions (compositing every VSync while anything moves); its IOSurface fault logging is fixed (no launch gain: more frames instead);
       next: VSyncs at 10-20 Hz (boot-arg wasm_vsync_hz, built, not measured: measure in Chrome), then cold-code emulation (AOT, ASIDs). Node numbers. Baseline in
       Chrome (bi-d17, 1 CPU, login still busy, one session): Safari's window ~3 min, example.com ~12 min, Terminal's prompt ~10 min; nothing timed on a
       settled desktop. Levers: items 1-4, 6 and the low-disk check (7a). Judge by app-open times in Chrome (window seen, first and second launch,
       busy and settled, repeated), not in Node.
1. [ ] Several CPUs (branch smp, worktree work/smp-tree, docs/smp-log.md there). Desktop in Node, kwemu 0023, kernel d6b3199, isa-warm18 clone, 4 GiB,
       3 complete runs each, order alternated, under the timing lock (2026-12-01 22:26 - 12-02 01:04, host load 1.5-4.4). Medians, s: Dock after start /
       TextEdit / Safari visible after `open` (5 min after the Dock): 1 CPU 102 / 124 / >=296; 2 CPUs 77 / 25 / 47; 4 CPUs 114 / 7 / 29. Spread large
       (1 CPU TextEdit 30-165, 4 CPUs Dock 108-195). "Visible" = lsappinfo's list, not a window seen. The 0022 run's 58 crash lines (lazily named class
       etc.) did not come back in 5 complete 4-CPU boots; analyticsd signal 11 (3 a boot) happens on bi-d19 and 1 CPU too: not SMP.
       rpc "two callers" (2 of 6 4-CPU boots): rpc.mjs claims before writing, serves once, reports the call in flight (smp 7992fd0, test
       tests/smp/rpc.test.mjs); since then 15 4-CPU boots without it, cause not shown. Dock later on 4 CPUs: the one kernel lock is held 49 % of
       the time (29 % on 2), CPUs wait 187 s for it per 330 s (35 s on 2), rpc waits under it 18 s; handoffs cheap; longer spinning within noise
       (smp-log 12-02). Chrome (?cpus=N; V8 158 runs the splat repro right): the GPU now has its own Worker (smp dc9395b; CPU 0's event
       loop was measured NOT blocked, so that was not the cause); on 2 CPUs the menu bar and desktop icon appear ~13 min after load, then
       presents stall while the guest crawls (date 25-56 s, ps > 80 s): no app window seen yet, so no Chrome app times. Next: why Chrome is
       ~5x slower than Node (disk via XHR on CPU 0, pipeline compiles: 663 s summed), less time under the lock, shared code, the 9-11 %.
       2026-12-02, Chrome as the owner boots (picked image, OPFS overlay, real Chrome via Playwright; smp-log 05:15-16:35): Dock 2-2.5 min
       on every kernel (bi-d19 1 CPU 138-149 s, SMP 1/2/4 CPUs 115-165 s): the slowness of 09:20 was the HTTP-range disk, not SMP.
       TextEdit window (screenshots): bi-d19 1 CPU 235 / 235 s (first / second launch); SMP 1 CPU > 300 s / 215 s; 2 CPUs 125 / 45 s;
       4 CPUs 100 / 20 s without the read cache, 20-35 / 10-20 s with main's OPFS read cache warm (4 runs; cache, warm profile and HOLD
       build not separated). Disk calls outside the kernel lock (smp a7426fb, per-CPU RPC slots): lock held 28-39 % either way, no app-time
       change: kept, no gain. Next: profile what holds the lock in Chrome on 4 CPUs, then finer locks there; separate the cache's share.
2. [x] kwemu pairs single-copy atomic: patches/kwemu/0023 (6b5016d). The first 0023 (c1c88617) failed because V8 13.6's Liftoff (Node 24.22) truncates
       memory64 addresses of v128.load*_splat to 32 bits; simd128 made LLVM use one in REV16/32/64, wrong when a CPU's kwemu stack is above 4 GiB
       (CPUs 1.., half the boots); 0022's JIT LD1R had the same exposure for guest pages above 4 GiB. Now no load*_splat; test/smp in a kernel's
       layout with --tier liftoff fails on c1c88617 and 0022, passes on 0023; 20 4-CPU perl boots 0 aborts (0022: 20, 0). Object
       work/kwemu-smp/kwemu-jit-0023b-atomics-mib16.o. 0024 (74eacb9): the build's tests reject any load*_splat (objects and every JIT module); test/smp "migrate" moves
       threads between CPUs. Chrome 158's V8 runs the repro right. After: IC IVAU epochs (count first; branch ring is on the old pair branch), shared compiled code between
       CPUs, Chromium Workers, large ranges (large2), ASID.
3. [ ] Ahead-of-time / background whole-function compile (tools/kwemu-aot): must cover arbitrary and downloaded code (a recording only orders the work; one
       session's functions cover 77 % of another's instructions; the cache slides per boot). Synthetic: 1.3x / 2.8x / 4.2-4.7x over the JIT; jitbench 0.85
       unexplained. Deciding test: replay of recorded macOS code (uncommitted: tools/kwemu-aot/replay*, trace.mjs).
4. [ ] Snapshots: Node, and Chrome on main (1 and 4 CPUs; see TODO 00 "Running"). Pages in use only (0c79ae5). The settled desktop (bi-d18, 4 GiB, host GPU) saved in 10.8 s (3776 MiB -> 939 MiB),
       resumed in 6.5-7.7 s from process start, first frame = the saved one but the clock, HID keys reach TextEdit; TextEdit window 32-58 s
       after `open` on two resumes, 84 s on one fresh boot (crossed midnight: not clean). Snapshot: work/snapdesk/snap (valid only while
       host/ and tools/xnu-node/snapshot.mjs are unchanged: hostHash). Multi-user: clocks, timers, TCP reset, randomness pass; re-run boot.test --mu
       once with the noise filters (bg.txt in resume 2 open). Next: Calculator/Safari on a resume
       (the disk floor stopped both tries), repeat the comparison >= 3 each; Chrome: the kernel lists pages in use (export), format into host/,
       OPFS file, lazydisk overlay, ?resume=1 (plan in agent-log 2026-12-01 evening).
       2026-12-05 (branch snap-fmt3, agent-log): format 3 + resume/save buttons; 4 CPUs resume 9.2 s to the saved desktop, save pause still ~40 s (native gzip),
       incremental re-save ~12 s. Open: typing after a page-driven resume (button) did not reach the shell in the single-user UI test.
5. [ ] bi-d19 (one clock reading per crossing, flush counters): built, never booted alone or through the full list; bi-d18's null syscall is 1.27x bi-d17's.
       More checker runs of kwemu 0022.
6. [ ] First login done by the disk maker (docs/first-login-in-disk-maker.md): smallest test is comparing boots 1-3.
7. [ ] tests/desktop/smoke.mjs end to end (its last steps have never passed); what the 12 minutes of the Safari page load are.
7a. [ ] (seen in the owner's Chrome boot, 2026-12-01 12:22, and in all four desktop boots of series A) "hfs: set VeryLowDisk": the 24 GiB full image leaves ~2.8 GiB free
       under HFS's 3 GiB limit. Give the full profile a larger (sparse) size in make-disk and compare a boot: whether the low-disk notice costs time is NOT known.
       2026-12-01 21:10: make-disk full now 40g (no new image made); work/isa-warm18-40g.img = isa-warm18 grown to 42.6 GB on the host (truncate,
       diskutil repairDisk + resizeVolume; fsck clean). Not booted yet: one boot to confirm the notice is gone, then a timed pair against isa-warm18.
7b. [ ] Same boot's unimpl lines: sort by answer. "nothing matches" = hardware a VM lacks (mostly fine); "(0, nothing done)" = Sandbox/Quarantine calls told
       they succeeded: check each number for one that changes behaviour; AMFI 95/96 ENOTSUP (secinitd, authd, many); launchd "assertion failed 358468: 0x1".
8. [ ] Live site: full new build (bi-d17 or later + HEAD host) after local checks; then the desktop there.
9. [ ] Not pushed: main since 4d944c7's successors (git push was refused by the safety check on 2026-12-01 10:22; owner can run `git push origin main`).
       Three home-directory paths were in tests/stack-switching (42de94e, fixed in 175a437). At the very end: recount tokens from the JSONL logs.
Dropped: stack switching instead of Asyncify (docs/stack-switching.md: 0.5-3 %, breaks snapshots and fiber migration).

## 0b. Emulator toward 5-10x native (owner, 2026-12-02)
Measured in Chrome: TextEdit first launch 25-30 s on 4 CPUs (235 s on 1). Ns/insn warm: block JIT ~2.8, AOT ~1.2-1.9, Apple core ~0.04.
Owner target: 5-10x native per core, then profile further; app open about 1 s (keep common apps open in the snapshot).
- [ ] Ceiling study (docs/kwemu-ceiling.md): ops per guest instruction by cause; a bound per cause from replays in Chrome.
  Levers to measure:
  - memory: direct-mapped shared cache, stack and heap; 32-bit memory guard pages vs memory64 checks;
  - jumps: return-address cache; inline caches on BR/BLR; direct calls and return_call in AOT modules;
  - flags: compare+branch fusion; lazy NZCV;
  - registers: in locals across functions; x0-x7, sp, lr, fp as params and multi-value returns.
- [ ] AOT: patches/kwemu/0025, OPFS cache across visits, shared across CPUs. Then pre-warm: compile WindowServer and the hot frameworks from the
      user's own disk at image pick. We ship a list of offsets only, never Apple bytes.
- [ ] Fewer repeated checks: exec-generation memo (branch memo, daad2c6). Land it after AOT's 0025, then measure in Chrome.
- [ ] WindowServer per-frame work: wasm_vsync_hz; Reduce Motion and Reduce Transparency; skip unchanged frames.
- [ ] WindowServer partial updates: check whether our display (XNUWasmDisplay) makes WindowServer redraw the whole screen each frame
      (no dirty-region or partial swap support) where a real Mac redraws only the changed region. If so, advertise and support it.
- [ ] Objective-C preoptimization: TextEdit spent 55 % of its instructions in getMethodNoSuper_nolock. Are the shared cache's ObjC tables
      disabled here? (agent on it, 2026-12-03)
- [ ] Native versions of hot library functions (memcpy, memset, bzero, strlen, objc_msgSend lookup), if the per-symbol profile says they are worth it.
      How gex does it (HeyPuter/gex `crates/gex-cgen/src/provider.rs`; AGPL-3.0, so we borrow the design, not the code):
      - It binds native wasm at a library's exported addresses in the dispatch table. The library's own internal calls land on stubs that go through the same table, so they reach the native version too.
      - Each provider is gated by build id.
      - `GEX_PROVIDERS=0` turns them all off for A/B runs.

      Our version:
      - At image pick, read `_platform_memmove`/`_platform_bzero`/`_platform_memset` and friends from the user's dyld cache export trie.
      - Gate on the cache UUID and ship no Apple bytes.
      - Add a knob that turns them off.
      For attribution, gex's profiler keeps a shadow call stack in a second wasm memory (`gex-emit/src/profile.rs`). That gives inclusive time per guest function.
- [ ] From the awesome-unkernel survey (2026-12-03). Do these after the clean reruns, one at a time:
  - bin01/unkernel 6e088fc (`java-hotspot-caches`).
    - Larger code caches: 128K blocks, 8192 JIT slots, 64K code marks, 2048 exec-TLB sets (KW_CPU_SIZE 9 -> 48 MiB per CPU).
    - Line-precise IC IVAU.
    - HotSpot javac gained 7-14 %.
    - First read our eviction, nursery-reset and IVAU counters on a TextEdit launch. Port it if they are not tiny. Check how it stacks with the validation epoch.
  - Snapshots, following jaunt (`packages/sdk/src/codec.ts`):
    - skip all-zero 64 KiB chunks;
    - hash chunks against the previous save;
    - zstd-wasm level 3 in place of the gzip CompressionStream (about 60 MB/s).
  - semistrict/unkernel d97f258 `paravirt-bulk`: memcpy and memset as single host ops (wasm memory.copy/fill). It needs a shim for libsystem_platform's memcpy. Measure the bulk-copy share of WindowServer first.
  - waarm64 (docs/jit.md):
    - regions of up to 64 blocks with registers and lazy NZCV in wasm locals;
    - blocks keyed by physical address;
    - batched compiles with a pressure-adaptive threshold.
    
    It claims 1.85x over stock unkernel on Perl. Its "tried and not kept" list is a free list of negative results. Compare with build-order steps 3-4 in docs/kwemu-ceiling.md.
  - Not useful: unxnu and xnu-unkernel (no real WindowServer), the semistrict TLB hoist (translation is about 2 %), fat-elf AOT, and upstream since c17c6b7 (no JIT commits). Watch upstream PR #193.
- [ ] From the tidemark survey (tidemarksh/tidemark, MIT/Apache-2.0, Rust; 2026-12-04). Its AArch64 engine is weaker than its x86 one and it has no Arm64 numbers, so these are ideas to reimplement, not code to copy. In order:
  - First measure, in the same `-Dkwemu-stats` TextEdit run as the bin01 counters above, the `generic` hand-backs by class (`tier.zig` `genClass`: AdvSIMD move/arith/ldst, FP, crypto). Tidemark found 60 % of AArch64 busy time in per-instruction SIMD/FP runtime calls. If ours is large, move the hot forms into `jit/vec.zig`: SIMD register loads and stores, shift by immediate, three-same, EXT.
  - Glue-by-throw for memory misses (tidemark `crates/engine/cpu/aarch64/src/engine/glue.rs`, `core/src/flow.rs`). The miss call passes live registers by mask and a fault throws a wasm exception, so there is no check after each call. The check was 21 % of the unit bytes there. This targets wasm size and V8 compile time.
  - Entry-slot sharing: a CPU arriving at an entry another CPU already compiled takes that translation (`dispatch.rs` `entry_slots`). Check whether our workers re-count hotness per CPU.
  - Jump-table recovery (`engine/switch.rs`): turn the cmp/adrp/ldr/add/br shape into unit entries.
  - Stack-window prologue check (`core/src/stack.rs`).
  - Code-page write protection in the TLB with per-CPU holders (`core/src/layout.rs`, `memory/src/lib.rs`). Compare with the validation epoch.
  - SMP hot words on their own cache lines; exclusives inline (`emit.rs` `load_reserved` / `store_conditional`).
  - Snapshot: nothing new for speed. It skips zero 64 KiB chunks and writes uncompressed in 4 MB batches from a worker.
- [ ] Upstream unkernel "better TLB usage" (pi0 on X, 2026-12-04: "might be done till tomorrow"; not in commits, PRs or branch names as of 09:00). When it lands, do these before rebasing:
  - Diff it against our TLB-related patches: 0021 flush filter, 0022 chain generations, 0026 validation epoch (`kw_set_pgd` / `flushAllKeep`).
  - Replay it on q9 and ws with the step2 harness (cheap and clean).
  - Then decide with the TLB miss, refill and flush counters from the TextEdit stats run. The oracle bounds the hit path at 2-5 %, so a gain would have to come from fewer flushes on context switches.

- [ ] Boot-to-boot spread (docs/boot-variance.md, 2026-12-03). On a quiet Mac the prompt ranges 30-103 s. The cause is that launchd starts 0-82 other services before the console shell (r = 0.84). The total of about 280 spawns stays the same, and all 4 guest CPUs are saturated for the whole boot. In order:
  - Log the job names of the early spawns.
  - Disable the useless heavy daemons in web/multiuser-prep.sh: analyticsd, which crashes every boot, then softwareupdated, mdmclient, airportd and others. That cuts total boot work, so the Dock and apps come sooner.
  - Start the console shell early.
  - Try a seeded-entropy option to make boots repeatable for A/B tests.

## 1. Desktop on screen (critical path)
- [x] WindowServer past user/temp dir, work intervals (privilege grant), HID shmem.
- [x] WindowServer through WSInitialize: privileges, IOHIDSystem on IOResources +
      HIDParameters + getService; it composites with CompositorMetal on XnuCpuMetal.
- [x] kwemu FEAT_FP16 and the rest of the ISA coverage scan's findings (f706082, patches/kwemu/0006; 262 probe classes match the Mac).
- [x] (done 2026-11-30, desktop in Chrome, tag desktop-in-chrome-2026-11-30) loginwindow to the autologin user xnu's session. First frames are on the display (WindowServer's logo and progress bar,
      Node experiments); what stops the login is in the UserAccountUpdater item below.
- [x] OD authentication: opendirectoryd crashed after each correct password (NULL SecureToken
      context: no APFS/AKS); tools/guest/od-nullsafe-lock.c. dscl -authonly works.
- [x] Guest Metal on the host GPU in the page (?gpu=1, tests/browser/gpu.spec.mjs; 0.5 ms/frame).
- [x] (desktop drawn in Chrome, hardware cursor plane 57532cc) WindowServer on the host GPU path: starts, composites and swaps frames. The login boot of 2026-11-30 was black (textures
      over guest memory never uploaded for sampling, 2 draws fetching the framebuffer); fixed in 69ee719, and the next boot
      (Node, experiment) showed the Apple logo and the progress bar: 193 draws, 0 dropped (agent-log). Not done: a frame
      compared with lavapipe's; anything after the logo.
- [x] Host GPU: the 95-186 s pipeline (QuartzCore's generic function): 9.5 s with the host's own f32 arithmetic, compiled
      in the background, and not needed with CA_DISABLE_GENERIC_SHADERS (stage-host-backend.sh). Not yet in a boot.
- [ ] Host GPU: isFramebufferReadSupported (our plugin says yes) makes QuartzCore fetch the framebuffer, not the GPU
      family; saying no is untried. RenderBox: 32 of 82 functions refused, SwiftUI processes will meet them.
- [ ] Host-GPU bundle in make-disk's full profile (plan: docs/gpu-install.md, 2b9e9a8; versions between page and disk, a request
      list for the page instead of a pack). Waits for the owner's OK on serving the GPL plugin.
- [ ] CoreImage's ci_stdlib and ci_filters metallibs (stitchable functions, 45/2218 in the scan): all 840 functions are visible
      stitchable ones, whose HASH is not the module's SHA-256 (AirWgsl's check is for the others); iconservicesagent's 12 dropped
      dispatches are 3 kernels with air.stitching_modules_signature metadata. Scope in agent-log. Also QuartzCore's remaining 21
      (scan report). Point sprites: no use recorded.
- [ ] (parked: WebGPU only) lavapipe path: a prefilled Mesa shader cache at make-disk time (12 s -> 1 s for 6 shaders; must be writable by
      each user; agent-log), and its Metal plugin's missing completionHandler: pipeline forms.
- [x] (dd21f13; shown in the HID fork's boot: analyticsd up, applekeystored refused; a whole make-disk run not tested)
      Login after SecurityAgent: securityd waits for com.apple.applekeystored, whose stand-in (make-disk: /usr/bin/true)
      exits without answering. Booted out of launchd, the login keychain was made at once. Then loginwindow waits
      (through syslog's lock) for analyticsd, which exits 1: no /private/var/db/analyticsd. Booted out too, gui/501
      starts. make-disk: applekeystored's job off and the account homes are in (work/isa-login2.img has both); both shown in the HID fork's boot (analyticsd up, applekeystored refused).
- [x] (past it: the desktop works) Login stalls in UserAccountUpdater (ScreenTimeUAU waits for ScreenTimeAgent): every App-Sandboxed process died at launch
      ("invalid container extension": Sandbox call 5 answered without a token). Kernel fix 8cd36d2 (port/bsd-wasm/wasm_sandbox.c,
      probe tests/darwin/probes/sbxprobe.c, 9d05d7b) is committed; no multi-user or GUI boot of it with the login image yet.
      Next: a desktop boot with it running (2026-11-30); call layout in agent-log (~09:10).
- [x] Shader coverage scan of all system metallibs (gpu/metal2webgpu/scan; "compiled" = valid WGSL, not checked
      pixels: tests/gpu/shaders.test.mjs compares some with Metal); translation cache, pre-translation.
- [x] Framebuffer fetch (PerPrimitive pass plan): one primitive per pass from a snapshot (tests/gpu/shaders.test.mjs).
- [ ] ?gpu=1 on the 32-bit-memory kernel: the guest cannot open the GPU (64 MiB arena). The page picks the memory64 kernel for
      ?gpu=1 where it works and says why otherwise (99ccc37); the 32-bit case itself is open.
- [x] Memory-pressure panic fixed; XNU_DRAM_MIB=2048; 8 GiB on branch wasm-16g-va.
- [ ] (Dock, Finder, menu bar and the desktop in the page: done in the local preview) a measured fps there (counter in place:
      46378e8, ?fps=1; no guest frame rate measured yet).
- [ ] IOSurface held by a port after its last client stays in our table (leak; on a Mac it goes); traps 8 (accepted without
      effect) and 0x1a (CopyDataValueBytes, now fails) not implemented (96e209d).

## 2. Input
- [x] Apple's IOHIDFamily built into the kernel (tools/xnu-hid); the host's keyboard and
      pointer are a HID device (port/hid-wasm); page keys are HID usages (web/keymap.mjs).
      Event wire format verified against this Mac (tools/xnu-hid/check-layout.sh).
- [x] (pointer and keys work in the desktop: 2387814) An IOHIDEventSystem in user space sees the kernel's event services (hidprobe finds
      0 so far; keys already reach the BSD console via the real IOHIDSystem); then
      WindowServer's cursor/keys.

## 3. Performance (make it usable)
- [x] Guest clock (user CNTVCT from the host counter; user timebase via trap).
- [x] Commpage timebase: EL0 reads CNTVCT again (patch 0037; 0.12 us per mach_absolute_time).
- [ ] GPU: replace in-guest lavapipe (LLVM JIT under kwemu) with host rendering: a
      recording Metal plugin -> ring in guest memory -> wgpu replay (docs/metal2webgpu.md,
      docs/metal-device.md); Node: Venus/virglrenderer on MoltenVK as an interim.
- [ ] Profile kwemu (JIT coverage, PAC ops) and the kernel (sha256 code signing, idle);
      boot-to-desktop time budget; snapshots in the browser.
- [ ] Multi-user load: the guest is CPU-bound, 25-30 % of user instructions interpreted
      (agent-log perf section; XNU_KW_STATS=1). Open: boot-to-loginwindow budget, an A/B of
      the launchd overrides (XNU_VM_PROFILE=1, off: one boot was slower), kwemu cache sizes.
- [ ] Waits on services that never answer (lead from HakiOS, oosexgang/hakios-xnu-kernel Documentation/darwin26-boot.md
      item 9, 2026-12-04). There, one job advertised a Mach service whose server never ran: com.apple.libEDR.Notification in backboardd.
      CoreAnimation waited out a 40 s timeout while holding its display lock, and 2 frames reached the screen in 290 s.
      With the name dropped so lookups fail at once, 3100 frames reached the screen. Without a server, the client also retried
      44 times a second. Our disabled.plist trim unregisters the names of the jobs it disables, so the risk sits in jobs that stay
      loaded but whose daemon dies, is refused, or never checks in. launchd then holds the port and clients block (PLClientLogger
      waits forever). Audit: a kernel counter of mach_msg receives that end in MACH_RCV_TIMED_OUT, per process with the
      timeout length, and of sends to ports whose receive right launchd still holds, plus processes that look the same name up
      in a loop. Check WindowServer against corebrightnessd and EDR first: we don't trim corebrightnessd. Also from there:
      ScreenTimeAgent busy-looping (we already disable it); Reduce Transparency/Motion did nothing for their software
      CoreAnimation.
- [ ] Flip the default size of kwemu's state from 9 to 32 MiB (patches/kwemu/0018): one commit with KW_CPU_MIB in
      port/osfmk-wasm/wasm_user.c, scripts/setup.sh (-Dkwemu-mib=32) and the shared work/unkernel build. Until then
      build with XNU_EXTRA_CFLAGS=-DKW_CPU_MIB=32 and zig build -Dkwemu-mib=32. bi-d14: launches 7-17 % faster than
      kwemu 0015 with 9 MiB (not separated from patches 0016-0018); 23 MiB more kernel data.
- [ ] kwemu patches 0007-0009 (threshold 2^18, TPIDRRO inline, stats table index; 71f9a78): measured in single-user only (process
      churn wall -8 %, CPU -23 %). Not applied to work/unkernel. Keep or drop by a multi-user before/after.
- [ ] (superseded by section 0.1) SMP: one CPU now (kwemu supports several; one Worker per CPU). Study in docs/smp-plan.md (2ebaa14, from the code, nothing
      run); not started, by decision.

## 4. Networking in multi-user
- [x] DHCP/DNS/HTTPS by name in multi-user (tests/macos net-multi-user).

## 5. Apps ("any Mac program")
- [ ] osascript fails in the guest: "osascript: can't open default scripting component" (2026-12-03, vsync bench). Is AppleScript.component
      missing from the disk (/System/Library/Components), or does the OSA component lookup fail? Needed for automation and for hiding apps.
- [ ] Terminal.app and Safari open (local preview, 2026-12-01). Ghostty (Metal), Chrome (GPU process, sandbox).
- [ ] Docker: QEMU TCG first (colima/lima), then Hypervisor.framework's kernel side
      (docs/hypervisor-plan.md: vCPU = kwemu at EL1 + stage 2).
- [ ] JIT for guest programs (MAP_JIT / pthread_jit_write_protect_np): tests/darwin/probes/jitprobe.c.

## 6. Quiet multi-user boot
- [x] UserEventAgent, nehelper, syspolicyd (CS_SIGNED), kmutil/warmd (device tree), amfid.
- [x] launchd malloc trap under memory pressure (wasm_pmap.c kernel refmod), swap
      directory /System/Volumes/VM, unencrypted swap, paging I/O without buf_map.
- [x] Swap under overcommit: compressor pool 1 GiB (512 MiB livelocked the pageout
      threads); multi-user memprobe 1100 MiB passes with swap. The vm_page_insert
      boot panic (2 GiB pool; 2 GiB of RAM with the 1 GiB pool) is 12377.1.9's kmem metadata
      fronts, not 4 GiB of KVA: gone in 121.6 (agent-log). 8 GiB KVA left at 3 GiB of RAM: ~130 MiB.
- [x] One machine profile (port/include/xnu_wasm_profile.h): VirtualMac2,1, macOS 26.6.
- [ ] IOKit classes daemons look up and find missing (boot log "IOKit lookup|wait"). Lookups and
      waits show who asks, not who is blocked: nothing in the logs read so far shows a daemon
      blocked by one (needs stacks). What a VZ guest has: the personalities of Apple's
      AppleVirtIO*/AppleVirtualPlatform kexts, not a VM that was run.
      - Future: the storage stack from Apple's IOStorageFamily (IOMedia, /dev/disk0; 8 processes
        ask). Of the 9 files tried (about 11,800 lines, 337.100.1) 8 compile against this tree with
        a stub TargetConditionals.h; IOBlockStorageDriver needs a DriverKit-generated header; not
        linked or run. Risk: it takes over the root disk's path (rd=wd0), and paging hands it
        IOMemoryDescriptors made from UPLs, which must follow wasm_disk.c's "current home" rule.
        Not a bare IOMedia named wd0: no driver beneath it, not what a VM reports.
      - Skipped: Ethernet (configd's IONetworkInterface is answered by XNUWasmEthernet.cpp;
        remoted's wait looks like USB-NCM; IONetworkingFamily: 8 of 12 files tried do not compile);
        IOPMPowerSource, AppleSMC (a desktop VM without a battery has none, as read from the
        kexts); AppleVirtIOEntropy, IOGPU (one process each; a class with no device behind it would
        be made up); AppleKeyStore, BootPolicy, AppleCredentialManager, AppleImage4 (state a VM
        gets from its host: not made up here).
      - Open, not looked at: IOHIDDevice. AppleVirtualPlatformARMPE (3 processes ask): renaming the
        platform expert, tried in one private single-user boot, changed no MobileGestalt answer
        (its one lookup matched); dropped.
- [ ] launchd SIGSEGV on the kernel without the pmap modified-bit fix (two runs): no fault address in
      the logs. The kernel wrote a core of pid 1 into the disk image both times; the images are gone.
      Keep the image of the next such run.
- [ ] cloudd: fails in sandbox_init_with_parameters before applying (under launchd, every policy call
      traced), cause unread, not a path length, not realpath (on the existing system paths tested;
      its own suffixed user directory was not). Read the error string with
      `log stream --process cloudd` in the next GUI boot.
- [ ] apsd, IOMFB_bics_daemon: count crashes on a build with 0b5b5c9 (before: 17 and 1 in one GUI boot).
- [ ] mobileactivationd, cryptexd: off in new cli/full images (make-disk; XNU_VM_PROFILE=0 keeps them);
      untested alone, with a login, or for cryptexd at all. cryptexd needs an answer for APFS grafts.
- [ ] mds (Spotlight dir: image rebuild).
- [ ] opendirectoryd: NULL lock, what the NULL-lock interposer covers; the HID fork's image
      does not have it (hid/logo, hid/in3: one SIGSEGV each).
- [ ] Read the boot's `xnu-wasm: unimpl:` lines and tools/xnu-facts/guest-scan.sh's
      report (missing sysctls, IORegistry classes/properties) for the next daemon fixes.

## 7. Ship
- [ ] Rebuild cli/full .dmg with all make-disk fixes; redeploy the site
      (`XNU_SITE_URL=https://xnu-wasm.lucasgelfond.online bash deploy/build-site.sh &&
      (cd deploy && wrangler pages deploy)`); network on by default; GUI mode in the page.
- [x] No import: disks read in place, on demand (web/lazydisk.mjs: a .dmg by its block table,
      ?disk=URL with Range requests, writes in an OPFS overlay); 233 MB fetched to boot a 3.8 GB .dmg.
- [ ] decmpfs LZFSE/LZVN; real WKdm/LZ4 for the VM compressor.

## 8. Any host: Chrome on any platform (docs/any-host.md; Firefox/Safari work, not targets)
- [x] Chrome, Firefox, WebKit (Safari's engine), Chrome-as-Pixel-7: boot cases 40/40
      (XNU_BROWSERS=all); web/compat.mjs checks and messages; web/compat.html.
- [x] 32-bit-memory kernel (patches/xnu/0046 XNU_WASM_KVA_GIB=4 + tools/xnu-link/lower32.sh) for
      browsers without memory64 (Safari 26 = all iOS); the page's default (faster in Firefox/WebKit);
      runs in this Mac's Safari 26.6 JSC (tools/xnu-jsc/run.mjs).
- [x] kwemu's JIT and up to 2 GiB of RAM in the 32-bit build (cap_mem32; patches/xnu/0047).
- [ ] Lower kwemu's JIT threshold for short programs, measured on an idle machine (compile cost itself is 1-2%; no boot regression found, docs/any-host.md).
- [ ] Full object build with -DXNU_WASM_KVA_GIB=4 (today port/kva4-rebuild.txt); carry 0046 into the 121.6 rebase.
- [ ] Real devices: iPhone/iPad Safari, Android Chrome, Windows (memory limits, OPFS quotas).
- [ ] A disk without a Mac, from Apple's restore image (docs/disk-from-ipsw.md; tools/ipsw/remote-zip.mjs).
