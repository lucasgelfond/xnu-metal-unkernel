# agent-log: xnu-wasm

For future agents (Claude Code or otherwise). Read this first. Append a dated
section at the end when you work on the project; don't rewrite history.

## Goal

Run XNU (Apple's open-source kernel) compiled to WebAssembly in a browser tab,
with macOS/Darwin arm64e user space executed by an emulated AArch64 CPU.
Model: unkernel (github.com/pithings/unkernel), which does this for Linux:
the kernel is native wasm, only user mode is emulated (kwemu: interpreter +
JIT to wasm, software MMU walking the kernel's own page tables, syscalls
return to the kernel as plain calls, JSPI for context switches, 1 CPU).

## Decisions (made with the owner, Lucas, 2026-11-28)

- Standalone project `xnu-wasm`, not an unkernel plugin. The upstream is not
  expected to take changes: carry them as `patches/kwemu/*.patch` on a pinned
  unkernel commit (see scripts/setup.sh), like xnulinux's `xnu-patches/`.
- **Two separate wasm modules**: XNU (APSL-2.0) in one, kwemu (GPL-2.0-or-later)
  in another, talking only through the narrow kw_emu.h ABI over JS imports.
  Do not statically link kwemu into the XNU module: APSL and GPL are
  generally considered incompatible. (Same trick as xnulinux: GPL fki.ko beside
  APSL xnu.ko.)
- Hosting: the site serves only open code (XNU, kwemu, ours). Users bring
  their own macOS disk: they pick a file locally, it goes into OPFS, it never
  goes to the server. A local `npx xnu-wasm prepare` tool (run on the user's
  own Mac) should turn their install into a bootable image; doing IPSW ->
  APFS -> merged-cryptex conversion in the browser is a later project (IPSWs
  are AEA-encrypted with keys from Apple's servers). A fully hostable demo
  can use only open-source Darwin user space (cf. xnulinux
  scripts/puredarwin-root.sh). The GUI demo will be shown by video. Keep
  "macOS" and Apple marks out of the branding.

## Pinned upstreams (scripts/setup.sh)

- pithings/unkernel `c4a2fb0f` (2026-11-28). kwemu = `src/a64`, `src/emu`,
  `src/cpu`, ABI `include/kw_emu.h`. Needs zig 0.16 (`pip install ziglang==0.16.0`
  works when ziglang.org is blocked). Build with `-Doptimize=ReleaseFast`: the
  upstream harness reads undefined memory under Debug/ReleaseSafe.
- apple-oss-distributions/xnu `xnu-12377.1.9` (`f6217f89`).
- AFK-surf/xnulinux `b180a6a4`: XNU as a Linux kernel module; its kexts,
  xnu-patches (AMFI/SIP stopgaps, 24 MHz counter), disk tooling and docs are
  the best reference for running stock macOS user space on a non-Apple ARM
  CPU and on a non-Apple kernel environment.

## Done

### 1. kwemu is reusable for XNU: PASS
- kwemu is AArch64 (README's riscv64 mention is stale), with a tiny C ABI:
  `kw_cpu_init`, `kw_run(cpu, regs) -> event` (BUDGET, SYSCALL, FAULT, ILLEGAL,
  BREAKPOINT, MISALIGNED, INTERRUPT), `kw_set_pgd`, TLB flushes, `kw_set_isa`.
  `struct kw_regs` = x0-30, sp, pc, nzcv, fpcr, fpsr, tpidr_el0, v0-31.
- Page tables are kwemu's own Sv48-layout format (not ARM descriptors): the
  XNU pmap for user space must write that format. kwemu never sets A/D; it
  faults and the kernel sets them.
- `src/emu/harness.zig` is a mini "kernel" over the C ABI (loads static ELF,
  demand paging, ~40 Linux syscalls): the template for XNU's user-mode glue.

### 2. FEAT_PAuth for arm64e: DONE (patches/kwemu/0001-pauth-tpidrro.patch)
- New `src/a64/pauth.zig`: PACIA/IB/DA/DB, AUTxx, Z forms, XPACI/D, PACGA,
  hint forms (PACIASP, AUTIBSP, 1716, XPACLRI...), BRAA/BRAB, BLRAA/BLRAB,
  BRA*Z, BLRA*Z, RETAA/RETAB, LDRAA/LDRAB (offset + writeback).
- PAC = SipHash-2-4(key128; ptr, modifier), field bits 63:56+54:48 (VA 48,
  TBI off). Failed AUT -> error code in bits 62:61 (no FEAT_FPAC), so use
  faults (kwemu faults on va >> 48 != 0).
- Keys in `state.Priv.pac_keys` (IA, IB, DA, DB, GA); new exports
  `kw_set_pac_keys(cpu, u64[10])`, `kw_set_tpidrro(cpu, v)`; new feature bit
  `KW_ISA_PAUTH` (1<<8), on by default. MRS TPIDRRO_EL0 now returns the value
  (Darwin's thread pointer; was hard-wired 0).
- Wiring: `decode.exec` tries pauth first; `ops.decode` turns every PAuth word
  into a `generic` op (branch forms end the block); `opexec.execGeneric`
  handles `.jump` (pc into x[zr], `.done`); `jitGeneric` returns 1 for PAuth
  branches so the interpreter runs them.
- Tests: `tests/a64/pactest.c` passes on the decoded tier, `--ref`, and
  `--lockstep`; a forged BLRAA faults; all upstream A64 guests still pass.
- NOT tested: the wasm64 JIT tier (`node test/a64-test.mjs zig-out`): the
  sandbox's Node 22 can't compile the module (needs table64/memory64, Node
  >= 24), and installing another Node was blocked. Do this first if you can.
- Perf: call-heavy code with pac-ret ~2.1x slower (fnbench: 449 -> 209 MIPS)
  because each PAC op is a `generic` op with SipHash. Fix: dedicated op kinds
  in ops.zig/opexec.zig + JIT emit, cheaper MAC (or per-block PAC cache).

### 3. XNU -> wasm compile triage: DONE (v3, full kernel)
Building XNU's inputs on Linux (no Apple toolchain):
- `tools/migcom/build.sh`: Apple's MIG compiler (bootstrap_cmds) builds on
  Linux with bison + flex (flex built from its GitHub release if missing).
- `tools/xnu-gen/gen_mig.py`: all kernel MIG headers (user side
  -DKERNEL_USER, server side -DKERNEL_SERVER -mach_msg2): 98 ok; the 14
  "failures" are *_types.defs (no subsystem, expected).
- `tools/xnu-gen/gen_config.py`: Python stand-in for doconf + config (csh,
  unifdef, flex): config DEVELOPMENT, SOC vmapple, MacOSX -> 155 attributes,
  183 options, 18 pseudo-devices; writes option headers (config's
  first-dependency rule: `<OPT> 0|1`, or `N<DEV> count` for pseudo-devices),
  `defines.txt`, and per-component source lists (876 C files in
  osfmk/bsd/libkern/pexpert/security/san).
- BSD syscall tables: `bsd/kern/makesyscalls.sh` runs as-is on Linux.
- Apple-internal headers (CoreEntitlements, TrustCache, img4...): PureDarwin's
  EXTERNAL_HEADERS (pinned, sparse clone); iBoot: `port/include/apple-internal`.
- Apple clang builtins (`__builtin_xnu_type_signature/summary`,
  `__builtin_xnu_types_compatible`): `port/include/apple_clang_compat.h`.
- Compiler: LLVM 21 (`zig clang`; clang 18 lacks `__builtin_clzg`).
- All of it: `scripts/xnu-prepare.sh`.
Differential compile (`tools/xnu-triage/tri3.py`): every C file the config
selects, `-fsyntax-only`, arm64-apple-macos14 vs wasm64 with -D__arm64__ (so
only real ISA dependencies differ), real per-component/per-object flags.
Results (`tools/xnu-triage/results/2026-11-28-full.json`):
- 876 files; **832 compile clean for arm64** (the 44 others are generation gaps,
  not wasm issues: ipc_entry_bits_t from a MIG variant, libkern/version.h from
  newvers, NBPFILTER/bpfilter header, a few MIG user-side prototypes).
- **829 of those 832 compile clean for wasm64.** The 3 left are arm64 MD
  files (arm64_hypercall.c, sme.c) and an arm-only test. **Every arm64-clean
  machine-independent file (755) compiles for wasm64.**
- What it took (all small): `port/include/wasm_compat.h` (ACLE builtins:
  barriers -> fences, ldrex/strex -> plain atomics on 1 CPU, rsr/wsr/wfe ->
  host calls; Darwin target predefines TARGET_OS_*, __nonnull...), and
  `patches/xnu/` (0001: trap value pinning, brk traps -> host call, DTrace SDT
  probes -> no-ops, speculation guards in C; 0002: skywalk NEON copies ->
  generic C). `-fblocks` is required.
- Static counts for scale: ARM MD code ~120k lines vs ~1.54M MI.
- Later the same afternoon (v4, after fixing generation gaps: two MIG
  flavours, per-component option headers, version.h, <san/...> remaps,
  libdispatch's firehose header): **868/876 compile for arm64, 864 of those
  for wasm64.** The 8 arm64 failures are holes in Apple's source drop
  (kern_stackshot's kdp_esync_find_owner, kperf's struct kpcdata, kdp_core's
  SPTMArgs, ...), not setup problems.
- **Real wasm64 objects** (`--obj --extra-flags=-O1`): codegen-only problems
  were static_if (asm goto + patch sections), current_thread (mrs TPIDR_EL1),
  OSMemoryBarrier/dmb, os_atomic dependency asm, flowhash ror, and
  __builtin_return_address (none on non-Emscripten wasm). Fixed in
  patches/xnu/0003 + wasm_compat.h; **every machine-independent file now
  produces a wasm64 object** (plus 47 of 49 generated MIG/syscall sources).
- **C++ (IOKit, libkern):** DriverKit headers come from Apple's closed `iig`
  tool; macOS-DroidVM publishes iig output for this exact tree, which
  xnu-prepare.sh fetches. tri3.py has a C++ mode. After fixing config's
  header rule (mkmakefile.c: a *selected* option as a file's first
  dependency gets no header; an unselected one gets `N<OPT> 0`), **980/985
  C+C++ files compile for arm64, and every arm64-clean MI file compiles for
  wasm64.** patches/xnu/0004 covers IOPlatformExpert (TLB) and OSBacktrace.
- **End-to-end check:** `W=/tmp/e2e scripts/setup.sh && scripts/xnu-triage-all.sh`
  from an empty directory reproduces everything (kwemu + tests, XNU inputs,
  syntax, objects, link) in ~25 min on 2 cores.
- **Final link of the day: 953 objects, 738 undefined, 5 signature
  mismatches.** 597 undefined are the arm64 machine layer, grouped per arm64
  file in `results/2026-11-28-link-report.md`; the plan for replacing them is
  `docs/machine-layer.md`. 104 are not in the open-source tree (corecrypto,
  libfirehose buffer code, compiler-rt __multi3 & co), 31 are MI files not
  linked yet, 6 C++.
- Earlier trial link (before C++): 826 objects
  link with 838 undefined symbols and 4 signature mismatches
  (results/2026-11-28-link-*.{json,txt}). Of the undefined: ~517 are what
  osfmk/arm64, osfmk/arm and pexpert/arm provide today (the machine layer to
  write), ~135 IOKit/libkern C++ (not compiled yet), ~112 not in the
  open-source tree (corecrypto, libfirehose's buffer code, compiler-rt
  128-bit helpers like __multi3, PE_state...), the rest kdp/stackshot pieces
  from the 8 failing files. The 4 mismatches are XNU prototype bugs that
  arm64 tolerates and wasm traps on (vnode_put, throttle_lowpri_io,
  vector_upl_set_iostate, proc_selfcsflags): fix the declarations.
Findings worth knowing:
- XNU ships an official "kernel as a user-space library" build
  (`tests/unit`, `RC_ProjectName=xnu_libraries`, `__BUILDING_XNU_LIBRARY__`)
  with mocks for CPU, pmap, threads (fibers), memory, `fake_kinit.c`. That is
  a ready-made seam list and probably the best skeleton for the wasm
  machine layer.
- xnulinux's `xnu-patches/0001-linux64-machine-layer.patch` (12k lines)
  shows which arm64 MD pieces a hosted XNU must replace: pmap, cswitch,
  locore, machine_routines, copyio, rtclock, commpage, cpu.

### 4. Darwin Mach-O on kwemu: DONE (patches/kwemu/0002-harness-darwin-macho.patch)
- The harness loads static Mach-O executables (LC_SEGMENT_64,
  LC_UNIXTHREAD; refuses LC_MAIN/LC_LOAD_DYLINKER: dyld's job), builds
  Darwin's exec stack (argc, argv, envp, apple[]), and services Darwin
  syscalls: number in x16 via `svc #0x80`, errors in NZCV.C with errno in x0,
  Mach traps for negative x16 (task_self etc. return fake port names).
- `tools/macho/mkstatic.py` + `static.ld`: builds a static arm64e Mach-O
  (cpusubtype ARM64E|PTRAUTH_ABI) from a freestanding ELF, no Apple linker.
  llvm-objdump accepts it as a valid arm64e MH_EXECUTE.
- `tests/darwin/hello.c` (write, getpid, ENOSYS carry convention,
  task_self_trap, BLRAA on a signed pointer, pac-ret B key) passes on the
  decoded tier, --ref and --lockstep.

### 5. wasm memory64 headroom: NOT DONE
Node 22 here lacks the JS API (`address: "i64"`). Browsers: Chrome's
memory64 limit is 16 GiB (unverified here). Test in Node >= 24 / Chrome.

### 6. The machine layer and boot in Node: DONE to first user program (2026-11-28)
**Milestone (2026-11-28 ~17:30 PT):** XNU compiled to wasm64 boots in Node,
mounts a RAM-disk root, execs an Apple-linked arm64e Mach-O
(tests/darwin/mac-built/hello_static) as init, runs it on kwemu, and its
`write(1, "hi\n", 3)` syscall prints `hi` through XNU's console.

How to run (after scripts/setup.sh + scripts/xnu-prepare.sh and one full
object build into OBJDIR, see below):

    . tools/env.sh
    XNU_RAMDISK=tests/darwin/mac-built/hello_static XNU_TIMEOUT=60 \
      bash tools/xnu-node/boot-iter.sh /tmp/e2e/xnugen/cfg /tmp/t18h/obj /tmp/bi

~1 min per iteration: incremental port compile (tri3 --incremental, .d
files), stub link, binaryen (--fpcast-emu, --asyncify, unoptimized), kwemu
link, Node run. Without XNU_RAMDISK it boots to "Waiting on ... IOMedia".

Full object build (needed after changing a header many files use, or a
global define): `tri3.py --jobs N --only-wasm --obj --extra-flags=-O1 OUT
$(cat objsrc)` (~1 h on 2 cores; much faster on the Mac). XNU tree files
changed since the last full build are rebuilt by boot-iter from
`port/rebuild.txt` (later objects win in select_objs.py).

What the port is (port/, every file explains itself at the top):
- osfmk-wasm/wasm_init.c: arm_init plus the bootloader's job (DRAM, RAM disk
  at the start of DRAM, device tree, boot-args). Before machine_startup it
  registers stand-ins for closed kexts: corecrypto (wasm_crypto.c: MD5,
  SHA-1/384/512, AES-ECB/CBC, ccrng, crypto_digest/hmac/random; XNU's own
  osfmk/corecrypto has SHA-256/HMAC/DRBG), the kprng (wasm_prng.c, host
  entropy), pthread (bsd-wasm/wasm_pthread.c, interim: per-process hooks
  only), AMFI (bsd-wasm/wasm_amfi.c: OSEntitlements, grant-all except
  Arcade).
- wasm_cswitch.c: kernel threads are fibers. Switch_context unwinds the wasm
  stack into the fiber's save area (Asyncify; host xnu_host.fiber_switch);
  continuations and thread_exception_return restart a fiber on a fresh stack
  (the host throws through the old one: xnu_host.fiber_restart). Fiber
  modes: thread_continue, continuation, user loop.
- wasm_intr.c + raw/wasm_sysreg.c: interrupts. The host models the IRQ line
  and the virtual timer as FIQ (tools/xnu-node/sysregs.mjs). MSR/MRS/WFE
  are C functions in raw/ (built without XNU headers). When the host says an
  unmasked interrupt is pending after a write (DAIFClr, timer reload) or a
  WFI, they run sleh_irq/sleh_fiq and the return path's preemption check,
  with PAN set. Idle: cpu_idle returns to Idle_context; Node skips its
  clock to the next timer deadline.
- wasm_user.c: user mode. thread_bootstrap_return and
  arm64_thread_exception_return restart the fiber in xnu_wasm_user_loop:
  user ASTs -> thread state to kw_regs -> kw_run (kwemu module) -> event as
  ESR -> sleh_synchronous. kwemu's static data and stack sit in the kernel's
  xnu_wasm_emu_area (its module is linked with --global-base read from the
  kernel's exports, tools/xnu-link/export_addr.py) and it imports the
  kernel's memory; kw_cpu (9 MiB) is kernel BSS. One PAC key set (zeros) for
  everyone for now.
- wasm_copyio.c: copyio primitives over the user page tables, vm_fault retry.
- wasm_pmap.c: user pmaps in kwemu's Sv48 format. pmap_switch(_user) must set
  thread->map (missing that broke exec's vm_map_switch). pmap_nest is still a
  no-op (shared region: Next steps).
- wasm_macho.c: a synthesized kernel Mach-O header (OSKext's kernel kext,
  UUID). commpage_text.gen.c: the arm64 comm page text, assembled from XNU's
  commpage_asm.s by tools/xnu-port/commpage_text.py.
- iokit-wasm/XNUWasmPlatform.cpp: built-in IOKit platform expert
  (IODTPlatformExpert, matched through KernelConfigTables), the interrupt
  controller behind XNU's PassthruInterruptController (IPIs as "AIC IPIs" to
  self, device IRQ sources) and a PMGR, so XNU's AppleARMSMP.cpp runs
  unmodified. NVRAM: an empty CHRP image as /chosen proxy data.
- bsd-wasm/wasm_disk.c: the host disk as BSD devices wd0/rwd0 (synchronous
  host I/O; Node: run.mjs --disk FILE, a GPT image exposes its first HFS+
  partition). With a disk, boot-args get rd=wd0 (IOFindBSDRoot patch).
- HFS is built into the kernel (apple-oss-distributions/hfs core/, pinned in
  setup.sh): tri3.py's "kext" component compiles it the way a kext sees the
  headers (no XNU_KERNEL_PRIVATE, no CONFIG_*, no meta_features.h, C17) plus
  port/include/kext_aliases.gen.h (the kext linker's KPI aliases from
  config/*.exports, e.g. sysctlbyname -> kernel_sysctlbyname); its IOKit
  personality is in KernelConfigTables; bsd-wasm/wasm_kmod.c gives built-in
  kexts the kernel's identity (OSKextGetCurrentLoadTag...). An empty HFS+
  volume mounts as root (tests/guests: hfs_empty_root).
- bsd-wasm/wasm_console.c: boot-arg wasm_init_console=1 gives init
  /dev/console as fds 0-2 (for test programs run as init).
- binaryen --fpcast-emu (boot-iter.sh): XNU calls many functions through
  pointers of another type (VOPFUNC, thread_continue_t, int-returning
  strategy routines); wasm traps on that, so every address-taken function
  gets a uniform-signature thunk. It replaced per-site fixes; the per-site
  helpers (xnu_wasm_call_*, tools/xnu-node/wasmsig.mjs) remain and accept the
  thunk type (code 99).
- Static constructors: __wasm_call_ctors from OSRuntimeInitializeCPP, in XNU
  link order (select_objs.py); the last kernel constructor is
  wasm_lastctor.c.
- Debug knobs: boot-args wasm_user_trace=1|2 (user events / every return to
  user), wasm_entitlements=0; wasm_copyio_debug (C); env XNU_STACK=1 (JS
  stacks for stubs), XNU_TRACE_FIBERS, XNU_TRACE_SYSREG, XNU_TIMEOUT.

Lessons (each cost time):
- XNU needs -ftrivial-auto-var-init=zero.
- printf from an interrupts-disabled context panics (console lock): use
  kprintf there.
- mockfs has bit-rotted: kalloc_type of a pointer typedef, a 4K-unit memdev
  base shifted by PAGE_SHIFT (patched in 0013).
- With every entitlement granted the kernel treats processes as Arcade
  titles and kills them (arcade_ast): keep a never-grant list.
- tri3 does not define XNU_PLATFORM_MacOSX, so MACH_VM_MAX_ADDRESS is the
  iOS 0xFC0000000. Define it at the next full rebuild.
- The stub linker's data stubs (weak, zero-filled) hide missing variables:
  PAGE_SHIFT_CONST (set by arm_init.c, which the port replaces) was 0, so
  HFS's PAGE_SIZE was 1. tools/xnu-link: `grep "char .*\[4096\]"
  link/stubs.c` lists them (55 now; nx_enabled, allow_*_exec,
  page_shift_user32, arm_hardware_page_size are defined since); audit the
  rest the same way.
- Extern declarations must match their definitions exactly (wasm checks
  call types): stub_link reports "signature mismatches", keep it at 0.
- The first copyout of a process's strings goes to another task's map
  (exec builds a new task): vm_map_switch must work.

## Next steps (in order)

1. More static guests (tests/darwin/mac-built: trap_static, mem_static;
   file_static needs a real file system). Run them as init with
   XNU_RAMDISK; compare with the *_dyn.out twins (format, not port numbers).
2. Root file system on the Mac: HFS + the host disk work (an empty volume
   mounts as root; exec then fails with ENOENT). Next: a populated image.
   On the Mac: `hdiutil create -size 256m -fs "Case-sensitive HFS+"
   -volname xnuroot -srcfolder ROOTDIR -format UDRW root.dmg` with
   ROOTDIR/sbin/launchd = a static guest and ROOTDIR/dev, /test/hello.c
   (file_static's input); then `run.mjs --disk root.dmg` (GPT is handled).
   The owner's 12 GB xnuroot.sparseimage: `hdiutil convert -format UDRW`
   first (sparse images are not flat). Linux cannot populate HFS+ (no
   hfsplus module here; hfsprogs only formats). Write support is on; set
   XNU_DISK_RO=1 for a read-only disk.
3. Shared region: pmap_nest (share the subordinate pmap's Sv48 tables for the
   shared cache range, 1 GiB-aligned at 0x180000000); the kernel-side arm64e
   auth rebase of the shared cache (slide info v5 with PAC signing: a
   software PAC equal to kwemu's SipHash pauth, keyed per shared region);
   then dyld (it lives in the cache; /usr/lib/dyld maps it,
   docs/mac-prep/dyld-loadcmds.txt).
4. The real pthread kext (libpthread kern/: threads, workqueues, psynch).
5. Code-signing policy: mark Apple binaries platform (CS_PLATFORM_BINARY,
   trust-cache-like), CS_VALID for ad-hoc signatures; no enforcement.
6. Per-process PAC keys (from the thread's jop/rop pid at switch).
7. Browser host: JSPI instead of Asyncify (WebAssembly.Suspending), OPFS
   disk, xterm console, the user-supplied disk image flow.
8. Performance: kwemu JIT tier (host jit imports), Asyncify -O1, fewer
   copies around kw_run (keep kw_regs as the thread's state).

## On the Mac (owner's laptop session): plan
1. `scripts/setup.sh && scripts/xnu-prepare.sh`. Made portable on
   2026-11-28 (getconf _NPROCESSORS_ONLN, sed -i.bak; env.sh picks
   Homebrew's llvm@18 clang, since Apple's clang has no wasm backend, and
   node@24). patches/xnu 0001-0015 verified to `git am` cleanly onto
   f6217f8 and reproduce the working tree exactly. Untested on macOS:
   fix what fails.
2. Full object rebuild with -DXNU_PLATFORM_MacOSX (add it to tri3.py's
   defines; MACH_VM_MAX_ADDRESS becomes 0x7FFFFE000000) on 10 cores.
3. A populated HFS+ root (above) with the static guests, then file_static.
4. hello_dyn: dyld from the shared cache, which needs pmap_nest and the
   arm64e auth rebases (Next steps 3); start with the slide info parser
   against the real cache file (docs/mac-prep/shared-cache.txt).

## Getting macOS user space onto the disk (owner's direction, 2026-11-28)
The kernel is ours (built from Apple's open source); user space comes from
the user's own macOS. Owner's requirements: no command-line tool that needs
Full Disk Access; one pasted command that leaves "Upload me to <site>.dmg"
on the Desktop (~5 GB of contents); the site does the rest locally (the
file never leaves the machine).
- scripts/make-disk.sh (DRAFT, untested; first run on the owner's Mac): as
  the user, no sudo, no Full Disk Access (system files are world-readable;
  the Mac prep did the same by hand). Sparse case-sensitive HFS+ image, plain
  cp (ditto fails: it copies SIP's restricted flag), shared cache from
  /System/Volumes/Preboot/Cryptexes/OS/System/Library/dyld, /bin /sbin /usr
  /private/etc, LaunchDaemons; `full` adds the frameworks' resources; UDZO
  so the browser inflates with DecompressionStream.
- Site import (to write): UDIF reader (koly trailer, blkx chunk table; vendor
  one if a maintained one exists), inflate into OPFS, make files root:wheel
  (they arrive owned by the user), add our own pieces (e.g. the Metal
  plugin bundle in /Library/GPUBundles).
- Later, a no-Mac path: drag in Apple's IPSW; in-browser zip -> AEA decrypt
  (root filesystem encrypted since macOS 15; open-source decryptors exist,
  key retrieval may need Apple's server, so maybe a proxy) -> APFS reader
  -> our disk. aea-tools' README describes the Rust chain.
- Graphics: vendor first (owner): xnulinux's CPU Metal stack unchanged in
  the guest (stage 1); for GPU speed WebMetal/AirWgsl or metal2vulkan, chosen
  by measurement; our own code limited to kext glue and wiring.

## Toward "any Mac program" (owner's question, 2026-11-28)
What arbitrary macOS user space needs, roughly in dependency order:
- Kernel: the shared region (dyld shared cache) with arm64e auth rebases;
  the pthread kext; a file system: HFS+ (convert the user's disk, as
  xnuroot does) or a read-only APFS kext, since system volumes are APFS;
  code signing as "everything valid, Apple binaries = platform"; no sandbox
  (Sandbox.kext is closed: its MAC hooks stay unregistered); AMFI as above;
  launchd's needs (Mach ports and XPC run in XNU itself).
- Devices (IOKit drivers over host JS): block storage (done: wd0), console/
  tty, a display + HID, a virtual NIC to the browser's fetch/WebSocket, RTC,
  entropy.
- Graphics: CORRECTED 2026-11-28 (an earlier note here said Metal had no
  open implementation; wrong). AFK-surf/xnulinux runs the full desktop
  (loginwindow, WindowServer, Dock, Finder, Safari) with: kexts/XnuDisplay
  (derived from macOS-DroidVM; imitates AppleParavirtDisplay, WindowServer
  swaps into a framebuffer the host reads), kexts/XnuCpuMetal (an
  IOAccelerator naming a Metal plugin), and gpu/xnu-cpu-metal: a Metal plugin
  in /Library/GPUBundles (an IOGPUMetalDevice subclass) over metal2vulkan
  (steelbrain/metal2vulkan, GPL: AIR -> SPIR-V, Metal runtime on Vulkan) over
  Mesa lavapipe (CPU, llvmpipe JIT) or Venus through a DRM bridge kext to the
  host GPU. Needs CSR_ALLOW_UNRESTRICTED_FS for /Library/GPUBundles. For us:
  the CPU path is guest user space + two kexts, so it runs on kwemu as is
  (port the kexts, blit the framebuffer to a canvas); slow until kwemu has a
  JIT (llvmpipe's generated code is emulated). Fast path in the browser:
  not Venus (no Vulkan in browsers) but a Metal-plugin-level bridge that
  replays command buffers on WebGPU. GPL pieces stay outside the APSL
  kernel module, like kwemu.
  Host side, proposed (owner pointed at gfx-rs/wgpu, 2026-11-28): wgpu (Rust,
  MIT/Apache) as the replay engine. Built to wasm it runs on the browser's
  WebGPU (WebGL2 best-effort); in Node it runs natively on Vulkan/Metal/D3D12,
  so one host renderer serves both, and on a Mac host it sits on real Metal.
  Shaders: AIR -> SPIR-V (metal2vulkan, which emits Shader/Logical SPIR-V) ->
  naga spv-in -> WGSL (browser) or MSL (Mac host). naga has no AIR or MSL
  front-end. WebGPU/WGSL lacks raw pointers, u64, bindless (argument
  buffers), framebuffer fetch, tessellation; all of it can be lowered in
  software (owner, rightly: "this stuff is all software"), at a performance
  cost, not a feasibility one: pointers -> offsets into heap storage
  buffers (u64 as 2x u32); argument buffers -> flattened into bind groups
  per draw by the replay engine, which sees their contents at submit time
  (dynamic indexing -> texture arrays/atlases); tessellation -> the fixed
  tessellator in a compute pass (Metal's is compute-fed already; no geometry
  shaders in Metal); mesh/object shaders -> compute + indirect draw;
  framebuffer fetch / tile memory -> copy + sample; shared storage ->
  dirty-range uploads at commit; missing formats (BC/ASTC) -> decode in
  compute. In the browser this work lives in the translator (AIR -> WGSL
  lowering passes): WGSL is fixed there. A wgpu fork only adds features for
  native hosts (Node/Mac), e.g. buffer device address on Vulkan/Metal.
  Guest side: an ABI-compatible Metal device (xnulinux's XnuCpuMetalDevice /
  Darling's Indium as models) that encodes commands into shared memory
  instead of executing them; a kext rings the host.
  PRIOR ART (found 2026-11-28, evaluate before building our own):
  BrowserPorts/WebMetal (AGPL-3.0, read-only mirror of browserports.dev):
  Metal on WebGPU with exactly this design: a guest Metal driver plugin
  (presents itself as AGXMetalA10.bundle, A10X capabilities) encodes calls
  into a wire protocol (control/stream/event channels); a Rust host executor
  validates against Metal's rules and replays on one WebGPU device (browser
  Worker via wasm32, or Dawn/wgpu-native). Shaders: BrowserPorts/AirWgsl
  (AGPL-3.0, Rust, no deps, wasm32-ready): its own bitcode reader, AIR
  metadata decoder, passes, interpreter, WGSL writer (no SPIR-V, no naga);
  refuses anything it cannot translate exactly. Building it needs an
  intrinsic table extracted from Apple's Metal compiler (a Mac), plus
  optional Metal reference outputs. Both serve unixnu-gex (BrowserPorts,
  AGPL-3.0): a Darwin personality on Puter's gex, which translates arm64 to
  wasm and reimplements the kernel in Rust (not real XNU); iPadOS 17.7.11
  userland, boots launchd's early tasks, the browser host runs static
  programs only. Plan on the Mac: make AirWgsl's intrinsic table, run it over
  metal2vulkan's fixtures next to the naga path, then decide (license is the
  owner's call: AGPL host side).
  naga trunk (wgpu bfa9aff1) vs 30.0.2 on the same SPIR-V: the 233
  expression failures are gone, and 260 now fail on push constants
  ("immediate data" types) instead; still 0/787 end to end. Tint's SPIR-V
  reader already handles PointSize (drops stores of 1.0) and gl_PerVertex.
  Name: metal2webgpu (guest Metal front + AIR->WGSL + wgpu replay), worth a
  standalone repo: testable on the Mac against real Metal (same program,
  compare rendered pixels). CPU rendering without a GPU: keep the same bridge
  and render on the host as wasm (or lavapipe natively under Node via wgpu on
  Vulkan), never in the emulated guest. Browsers do not give users a
  software WebGPU adapter (Chrome's fallback adapters are not shipped), so the
  browser CPU path is our own: a tiled rasterizer in Rust/wasm (SIMD, threads)
  with shaders compiled from naga IR to wasm at pipeline creation.
- CPU: kwemu covers ARMv8.x + PAuth + the crypto extensions; an illegal
  instruction is a test-suite bug (below). hw.optional.* sysctls must match
  what kwemu implements, so programs do not pick unsupported code paths.
- SMP: one CPU now. kwemu supports several CPUs with wasm threads + shared
  memory and XNU is SMP-ready; the fiber model becomes one worker per CPU.

## Testing, fuzzing and architecture (owner's request; plan, not done yet)
- Layered tests, each runnable in Node CI and on the Mac:
  1. kwemu alone: unkernel's A64 suite and lockstep against the reference
     interpreter; add differential runs against real hardware on the Mac
     (the same static program, register dumps compared after every syscall).
  2. Machine-layer self-tests behind a boot-arg after kernel_bootstrap
     (crypto KATs exist; add pmap enter/remove/protect/nest invariants
     checked by walking the Sv48 tables, copyio at 4K/16K boundaries,
     fiber switch/restart stress with many threads, interrupt delivery at
     every unmask point).
  3. XNU's own tests: osfmk/tests (XNUPOST, CONFIG_XNUPOST is on) and
     bsd/tests in-kernel; xnu/tests (darwintests, user space) once dyld and
     libSystem run.
  4. Syscall conformance: a generated static test per BSD syscall and Mach
     trap (tests/darwin/mac-built style), run natively on the Mac (dynamic
     twin) and under xnu-wasm; diff the transcripts (normalize pids, ports,
     addresses).
- Fuzzing: (a) syscall fuzzing inside a static guest, syzkaller-style,
  generated from bsd/kern/syscalls.master and the MIG definitions, with the
  kernel built with asserts and zone poisoning (crashes are panics with wasm
  backtraces); (b) kwemu instruction fuzzing against the reference tier
  (exists) and against the Mac; (c) file-system image fuzzing for HFS
  (mutated images on the RAM disk). Deterministic boots (seeded host PRNG,
  virtual clock in Node) make every crash replayable from a seed.
- Architecture checks: every port file names the XNU/arm64 piece it
  replaces; reuse-first (port/reuse.txt) keeps Apple's code in charge;
  patches/xnu stay small and under #if __XNU_WASM__; host imports are a
  short documented list (stub_link.sh prints them) shared by the Node and
  browser hosts. A CI check that the counts of trap stubs, silent defaults
  and host imports only go down, and that every stub-defaults entry
  carries a reason.

## Environment notes

- Cloud sandbox: GitHub + PyPI + npm reachable; ziglang.org, apt and most
  other hosts are blocked. No qemu-aarch64.
- airspace boxes (2 vCPU, 4 GB, billed, wiped after 10 idle min) are worse
  than the sandbox for builds; don't use them for this.

## Log

- 2026-11-28 (Claude, cloud session): spikes 1-3; repo created.
- 2026-11-28 afternoon (same session): XNU-on-Linux generators, full-kernel
  triage, wasm patches 0001-0004, real wasm64 objects for all MI C and C++,
  trial link (953 objects, 738 undefined), Darwin Mach-O loader,
  docs/machine-layer.md, end-to-end pipeline verified from scratch.
- 2026-11-28 evening (same session): fibers + Asyncify, IOKit platform,
  interrupts/timer/idle, corecrypto/kprng/AMFI/pthread stand-ins, copyio,
  RAM disk + mockfs root, kwemu as a second module, binaryen fpcast-emu;
  the first arm64e Mach-O runs as init and prints "hi" (patches 0010-0013).
- 2026-11-28 ~18:25: all three static guests pass (tests/guests/run.py, 3 s
  each; 0 link signature mismatches, patch 0014); the host disk + HFS built
  in mount an HFS+ root (patch 0015, hfs_empty_root test).
- 2026-11-28 night (Claude, on the owner's Mac, M5/10 cores): tasks 1-3 of
  STARTING_ON_MAC.md.
  - setup.sh ran unchanged on macOS; the kwemu JIT tier (wasm64+jit,
    Node 24) passes all A64 guests including pactest (spike 2's open item).
  - xnu-prepare.sh ran unchanged. tri3.py's header forwarder picked
    libsyscall's mach/string.h for <string.h> (APFS directory order differs
    from ext4): user-space copies excluded, arm/ and machine/ copies last.
  - Full pipeline (syntax both sides + 963 wasm64 objects + trial link) with
    -DXNU_PLATFORM_MacOSX: **54 s** on 10 cores (`scripts/xnu-triage-all.sh`,
    objects in work/triage/objects/obj). 980/985 arm64-clean as before.
  - The 47-bit user VA made pmap_destroy's pmap_remove(min, max) walk
    2^33 pages: boot took 60 s. sv_next_mapped() skips absent page-table
    subtrees: boot 0.6 s. tests/guests/run.py 4/4 (hdiutil makes the HFS
    image on macOS; Node 24 needs no memory64 flag).
  - Paths: everything lives in the repo's work/ (setup.sh's default;
    env.sh now defaults W and XNU_SRC there and adds work/bin for zig).
    Boot build: `bash tools/xnu-node/boot-iter.sh work/xnugen/cfg
    work/triage/objects/obj work/bi` (absolute paths).
  - Browser host: host/kernel.mjs is the one host (Node CLI run.mjs and
    web/worker.mjs). web/serve.mjs serves web/, host/, build/ (work/bi),
    guests/ with COOP/COEP. tests/browser (Playwright 1.65.1, Chrome
    Headless Shell 159): the cases of tests/guests/cases.json through the
    page's file input; **4/4 pass, boot ~0.45-0.5 s each, fetch+instantiate
    ~80 ms, wasm memory 8192 MiB declared/reserved (22.7 MiB at
    instantiation)**. Disk case: 64 MiB image into OPFS in 60 ms.
- 2026-11-29 early (same Mac session): tasks 4 and part of 5.
  - file_static reads /test/hello.c from an HFS+ root (Node + Chrome,
    case hfs_file_static: hdiutil -srcfolder on macOS). 5/5 both.
  - Real root: `hdiutil convert ~/xnu-wasm-prep/xnuroot.sparseimage -format
    UDRW -o work/xnuroot.dmg` (a real 12 GB on APFS: the Mac had 24 GB
    free, 8.7 GB after; too big to also copy into the browser's OPFS here),
    then `node tools/xnu-node/hfs-rootown.mjs work/xnuroot.dmg`, then
    `node tools/xnu-node/run.mjs work/bi/xnu.wasm --boot --disk
    work/xnuroot.dmg` (add XNU_BOOTARGS=init=/test/file_static for a guest).
  - **Apple's /sbin/launchd runs**: libignition prints its banner and boot
    spec, preboot fails (no Preboot volume: error 25, harmless), dyld maps
    the 13-file shared cache through shared_region_map_and_slide_2_np, slides
    it (v5), runs cache code, and libSystem's init reaches
    bsdthread_register: the pthread kext (Next steps 4) is the next wall.
  - What it took, in order (each was the next failure): thread_selfid in the
    pthread stand-in; trust cache lock init without AMFI (0017); an empty
    trust cache interface in the AMFI stand-in; root:wheel ownership
    (hfs-rootown); SIP off in the device tree (lp-sip0 0x67); pmap_nest
    (copyin of the slide info from the nested region); PAC: decided **off**
    for user space instead of a software PAC in the kernel: kwemu
    KW_ISA_PAUTH_NOP + arm_user_jop_disabled() = TRUE, the kernel writes
    unsigned pointers everywhere (0018 compiles the dyld pager's arm64e
    formats; 0019 fixes XNU never storing auth rebases without ptrauth);
    dyld's dynamic config page (0020: kernel accesses to a fresh pageable
    kernel mapping cannot fault pages in; vm_fault() them first; wiring
    instead broke vm_map_seal's copy-strategy assert); LDAPR in kwemu;
    hw_lck_ticket_reserve_orig_allow_invalid.
  - General lesson: any XNU code that vm_map_enter()s an object into the
    kernel map and then touches it relies on kernel page faults, which this
    port does not have; grep for that pattern when data goes missing.
  - Debug knobs: XNU_POKE=shared_region_trace_level=4 (and
    shared_region_pager_data_request_debug=1) via the host; dyld's source
    (dyld-1378) is in ~/xnu-wasm-prep/src/dyld; llvm-objdump + nm on the
    image's /usr/lib/dyld (loaded at 0x1030bc000 in these boots).
- 2026-11-29 (same session): the real pthread kext is built in
  (libpthread kern/, tri3 "pthread" component). launchd gets past
  bsdthread_register and dies of SIGSEGV from stack exhaustion: recursion
  in libsystem_malloc's _xzm_xzone_malloc_tiny right after mprotect()s of
  its 0xb23000000 region. Next: find why the xzone allocator falls back into
  itself (suspects: mprotect/vm_map semantics on the xzone region, DC ZVA
  size vs DCZID_EL0/commpage, a hw.optional/commpage capability dyld or
  malloc reads). Symbolicate cache pcs: unslid = pc - slide (0x9374000 in
  these boots), then `dyld_info -arch arm64e -disassemble
  /usr/lib/system/<lib>.dylib` on the host (same macOS build).

## Owner's goals after task 7 (2026-11-29)
Parity with unkernel's functionality, for macOS: run Terminal; the web from
inside (networking works); keyboard input piped in; download and use an app
like Ghostty; run Google Chrome inside; ideally Postgres in Docker, connect,
query (Docker on macOS needs a Linux VM via Hypervisor.framework: last).
Work autonomously: try small versions, test, bug-bash; don't wait.
- 2026-11-29 ~01:00 (same session): **an interactive macOS shell.**
  `XNU_BOOTARGS=-s node tools/xnu-node/run.mjs work/bi/xnu.wasm --boot
  --disk work/macos-cli.img` (+ `--input tests/macos/shell-basics.txt`, or
  type: stdin is the keyboard) -> Apple's launchd single-user mode ->
  `localhost:/ I have no name!#` (bash 3.2.57); uname/sw_vers/ls/cat/wc
  work; boot-to-prompt + 7 commands = 4.0 s. Image: `XNU_WASM_OUT=$PWD/work/
  macos-cli.dmg scripts/make-disk.sh cli`, `tools/xnu-node/udif-expand.mjs`,
  `tools/xnu-node/hfs-rootown.mjs` (what the browser import does).
  Multi-user boot stops at applekeystored (pid 13): it strcmp()s a NULL
  preboot mount point (AppleKeyStore kext, Preboot/APFS layout missing).
  Lessons: kwemu PAC must keep the top byte for D keys (TBI); arm64
  division never traps (tools/xnu-link/arm64_div.mjs); JS `p += u()` reads
  p before u() advances it.
- 2026-11-29 ~02:30 (same session): **the browser runs the macOS shell**
  (tests/browser/macos.spec.mjs: 3.4 GB image -> OPFS -> single-user bash,
  prompt in 24-28 s, commands typed through the SharedArrayBuffer keyboard
  ring) and **macOS has a network** (en0 -> unkernel's MIT NetStack over host
  sockets, `run.mjs --net`; tests/macos/net-basics.txt: ping 10.0.2.2,
  curl http://1.1.1.1/ -> HTTP 301). Not yet: DNS (getaddrinfo needs
  mDNSResponder, single-user runs none), HTTPS (no RTC: the date is 1970),
  the browser's network (Wisp backend; needs a Wisp server), DHCP in the guest.
  kwemu's JIT tier is on. Lessons: ISR_EL1 must be modelled (WFI with
  interrupts masked); grant-all entitlements bite again (App Clip ->
  NECP denies sockets); mbuf_allocpacket may chain (ask for one buffer).
- 2026-11-29 ~01:45 (same session): bug-bash and apps.
  - tests/macos/run.py 5/5: shell-basics, tools (ps id sysctl sed sort awk
    find bc tar gzip openssl shasum sqlite3 perl vm_stat df plutil zsh),
    net-basics, net-download (jq), net-apps (ripgrep: Rust, threads; fzf: Go).
  - Fixed on the way: kwemu UDOT/SDOT (file), LDAPUR (ripgrep), copyio bit 55
    (ps, patch 0022), the RTC (date was 1970), XNU_TS shredding lines,
    --input prompt detection, idle busy-looping at a prompt (now sleeps).
  - Browser: xterm.js console; Wisp server in web/serve.mjs + ?net=1: the
    browser's macOS downloads jq over HTTPS and runs it; tests/browser 9/9
    incl. bench.spec.mjs (JIT: int 228 -> 34 ms in Chrome, same as Node).
  - CI (.github/workflows/browser.yml): the whole pipeline builds from
    scratch on ubuntu-24.04 and Chrome boots the guests on ubuntu + windows.
  - Not done: multi-user boot (applekeystored needs the APFS Preboot/keybag
    layout via IOKit: big); configd/mDNSResponder (getaddrinfo: use
    /etc/hosts via dig for now); GUI (Terminal.app, Ghostty, Chrome need
    WindowServer: task 6); Docker (needs Hypervisor.framework); python3 and
    git are Xcode shims (need the Command Line Tools on the image).
  - Next, in order: (1) multi-user boot: AppleKeyStore stand-in or skip the
    keystore boot task; IOMedia for wd0 (disk0 naming); (2) task 6 stage 1:
    xnulinux's XnuDisplay/XnuCpuMetal kexts + its CPU Metal stack, a canvas;
    (3) profile kwemu (pauth/generic ops) and the kernel (sha256 for code
    signing pages, audit_worker).

## Status after the first Mac session (2026-11-29 ~03:30)
Against STARTING_ON_MAC.md:
1. Setup: done (setup.sh, xnu-prepare.sh run on macOS; fixes committed).
2. Full build with XNU_PLATFORM_MacOSX: done, 54 s on 10 cores.
3. Browser host + browser tests: done (host/kernel.mjs shared; web/ with
   xterm.js, OPFS, UDIF import, Wisp network; tests/browser 9/9; CI builds on
   ubuntu and boots in Chrome on ubuntu + windows).
4. Real root disk: done (make-disk.sh works: cli/dev/full profiles, journaled
   case-sensitive HFS+, dslocal from dscl, no prompts; file_static; the
   whole macOS user space boots single-user and multi-user).
5. Dynamic programs: done far beyond hello_dyn: pmap_nest, the shared cache,
   PAC off (KW_ISA_PAUTH_NOP + TBI-aware strip), the real pthread kext,
   libdispatch's kernel firehose, pseudo-devices (ioconf.c), RTC, en0.
6. Graphics: not started. Finding: xnulinux's XnuDisplay subclasses Apple's
   closed IOMobileFramebufferLegacy (xnulinux runs Apple's kexts natively;
   we cannot run arm64 kexts in a wasm kernel). Options: reimplement the
   IOMobileFramebuffer family surface WindowServer uses, or check whether
   arm64 WindowServer still accepts an IOFramebuffer (IOGraphics is open).
7. Profile/speed: JIT tier on (6.7x on integer code, same in Chrome and
   Node); boot-to-shell 4 s; idle sleeps when interactive. Profiles:
   kwemu runOps and JIT code dominate; SHA-256 (code signing) ~4 %.
Owner's app goals: shell, keyboard, network, download-and-run (jq, ripgrep,
fzf), dev tools (clang, python3, git) all work single-user, in Node and
Chrome. Not yet: Terminal.app / Ghostty / Chrome (GUI: task 6), Docker
(needs Hypervisor.framework), multi-user console (below).

Next, in order:
1. Multi-user console: bash (org.xnu-wasm.console, multiuser-standins.sh)
   blocks in getpwuid: opendirectoryd (pid ~69) runs but its main thread
   waits in mach_msg2 for a reply nobody sends. Get its os_log (log show
   from single-user against /var/db/diagnostics, or a firehose reader on the
   host), find the service it waits on. Then configd's DHCP on en0 and
   mDNSResponder give getaddrinfo without /etc/hosts.
2. Task 6 as above; WindowServer (full profile image: frameworks).
3. The journal question: an image this kernel mounted read-write got
   corrupted when macOS attached it afterwards (unreplayed transactions,
   maybe a block-size mismatch in the replay): find out before shipping the
   browser import of user disks that are written to.
4. AppleKeyStore: applekeystored is a stand-in that exits 0; FileVault/
   keybag-dependent services will misbehave until there is a real answer.
Lessons of the night (each cost time): JS `p += f()` reads p first; APFS
directory order exposed a header-forwarding bug; arm64 division never traps
(tools/xnu-link/arm64_div.mjs); PAC must keep the top byte for D keys;
ISR_EL1 must be modelled; grant-all entitlements bite (Arcade, App Clips);
config's ioconf.c (pseudo_inits) is not optional; kernel VAs here have no
bit 55; wasm has no frame chain (backtraces empty); taskgated upcalls block
exec without code signing; never mount a guest-written image on the host.

## Multi-user console shell (2026-11-29 ~04:20)
Done: `bash` on /dev/console under launchd in a multi-user boot
(tools/xnu-node/multiuser-standins.sh, tests/macos case `multi-user`):
pid 41, parent launchd; `launchctl list` 382 services; 55 processes; `id`
resolves through opendirectoryd; TCP out works (nc to 1.1.1.1:80).
What it took:
- kwemu TBI for data accesses (patch 0003 ...-tbi): tagged pointers
  (libmalloc, objc) faulted forever; that was opendirectoryd never answering
  getpwuid and Installer Progress spinning at 84 % CPU.
- copyio faults run with PAN set (a fault blocked in throttle_lowpri_io
  panicked "context switch with PAN disabled").
- watchdogd stand-in (exit 0): it traps without IOWatchdog and launchd
  panics on its consecutive crashes.
- patch 0026: connection-port send rights movable. The disk's macOS user
  space is newer than the XNU sources (25.6 vs 25.0); its libxpc moves them
  and our policy table made that a fatal kGUARD_EXC_IMMOVABLE (curl,
  powerd, remoted, dscl...). Patch 0025 prints the exception in the
  force-exit log line, which is how this was found.
- boot-arg wasm_user_trace_name=NAME (pids vary between boots); trace=3
  prints x3..x5 too (mach_msg2 passes the header in registers: x3 =
  remote|local names, x4 = voucher|msgh_id).
Open (next):
- configd does not answer in multi-user (scutil --proxy, ipconfig, and so
  curl, which asks configd for proxies, hang). The same configd answers in
  single-user started by hand (`configd -d &`), and a kickstart does not
  help. scutil's last message is an XPC pipe one ('w00t', msgh_id
  0x77303074) to its bootstrap port; find which call never gets a reply.
  Suspects: a daemon configd's plugins call synchronously that is
  crash-looping or exits 78 in multi-user (many do: timed, locationd,
  analyticsd, distnoted... `xpcproxy exited due to exit(78)`), or launchd
  holding a demand-launch port for one.
- en0 is not an IOKit interface, so configd's InterfaceNamer never sees
  it: no automatic DHCP in multi-user. A small IONetworkInterface nub
  for en0 would fix that (IONetworkingFamily is open source).
- Crash-loopers to quiet: powerd, bluetoothd, loginwindow
  (libLaunchServicesSupport missing in the cli image), corebrightnessd,
  PerfPowerServices, nesessionmanager, kernelmanagerd/kmutil/warmd (brk).
- tests/macos `multi-user` is opt-in (`python3 tests/macos/run.py
  multi-user`): by hand the console shell answered every command twice;
  under the test runner twice the line after the first prompt was never
  echoed (launchd floods the same console; launchctl list also stalled
  once). Make it reliable: launchd's log off the console (it logs there
  because /var/log/com.apple.xpc.launchd/launchd.log does not open) and
  find the stalled XPC replies.

## Multi-user networking: the chain of blockers (2026-11-29, morning)
Each layer hid the next; the tools that found them are now in the tree.
- Console flood: launchd mirrors its log to the console when
  /var/log/com.apple.xpc.launchd/ is missing (make-disk creates it). The
  "lost input" was run.mjs's 4 KiB prompt window (now 1 MiB, retested only
  after new output).
- Browser multi-user: ?multiuser=1 boots single-user, types
  web/multiuser-prep.sh one line per prompt, `exit` -> launchd continues to
  multi-user. No host disk tools needed; tests/browser covers it.
- curl/scutil hung on com.apple.cfprefsd.daemon (a port only launchd held):
  cfprefsd exits 254 when qtn_proc_apply_to_self fails -> interim
  "Quarantine" MAC policy (wasm_sandbox.c). Found with the trace's
  receiver names ("its name 0x..." matched against `launchctl dumpstate`).
- decmpfs types 3/4 (zlib) in the kernel (wasm_decmpfs.c): cp keeps macOS's
  transparent compression; 5,000+ unreadable-file errors per boot before.
- configd's network plug-ins never started. In order:
  1. plug-ins missing from the disk (/System/Library/SystemConfiguration;
     make-disk now copies every small /System/Library dir);
  2. the IOKit registry never quiet: busy count held for the kext daemon
     (patch 0027 drops it: no kext collections here);
  3. InterfaceNamer needs an IONetworkStack connection before it reports
     done (XNUWasmPlatform publishes a stand-in whose user client accepts
     the naming commands) -> Plugin:InterfaceNamer appears;
  4. the plug-in thread then blocks in a MIG call to fseventsd, whose
     executable lives inside CoreServices.framework (not on the cli image):
     make-disk copies LaunchDaemons' executables found in frameworks.
- Reading configd's own log: boot configd's plist aside in the prep step,
  then run `OS_ACTIVITY_DT_MODE=1 /usr/libexec/configd -d -v` by hand
  (os_log goes to stderr). Configd's source: apple-oss-distributions/configd.
- Still open: getpwuid(0) fails (`id` prints uid=0 without "root";
  CFPreferences then thinks root has no home), logd refuses `log show`,
  kmutil traps at start, crash-looping hardware daemons.

## Handoff (2026-11-29 ~12:10)
State: TODO.md is the ordered list. Live site: https://xnu-wasm.lucasgelfond.online
(Cloudflare Pages project "xnu-wasm"; relay Worker "xnu-wasm-wisp" routed at /wisp/
on the same host; wrangler is logged in on this Mac; DNS edits need the owner).
Deployed build predates: en0-in-IOKit, Clear stored disk button, raw-image guard,
boot mode by image. Redeploy: `XNU_SITE_URL=https://xnu-wasm.lucasgelfond.online
bash deploy/build-site.sh && (cd deploy && wrangler pages deploy)` from a clean tree.

Multi-user networking, where it stands: configd plug-ins run (Plugin:KernelEventMonitor,
Plugin:IPConfiguration, Plugin:InterfaceNamer in the store; State:/Network/Interface
lists en0); en0 is published in IOKit (port/iokit-wasm/XNUWasmEthernet.cpp) with the
properties SCNetworkInterface.c reads; IONetworkStack stand-in accepts naming. Yet no
Setup:/Network/Service is created, `ipconfig set en0 DHCP` sends nothing (net tx 0),
`networksetup -listallhardwareports` hangs, scutil --dns is empty. configd's own log:
under launchd it logs only with `-d` (os_log otherwise; OS_ACTIVITY_DT_MODE alone does
nothing there): the single-user script work/mu25.txt inserts -d -v and
StandardErrorPath=/var/log/configd.log into its plist, then multi-user `cat`s it; it
shows only PPPController lines, i.e. InterfaceNamer/PreferencesMonitor log at a level
-v does not show. Next ideas: run `networksetup` with the user trace
(wasm_user_trace_name=networksetup) to see what it waits on (receiver names);
`scutil --prefs` / create the service by hand with `networksetup -createnetworkservice`
once it stops hanging; check that SCNetworkInterfaceCopyAll sees en0 (it needs a "bus"
parent above the controller: ours is XNUWasmPlatform).
Test images: work/macos-cli.dmg (current make-disk, multi-user baked in) expanded to
work/macos-cli.img; boot clones with `cp -c` (work/macos-mu3.img). Prompts: single-user
"root# ", multi-user "xnu-wasm# ". run.mjs --input waits for XNU_PROMPT per line.

GUI: an agent (this session) is implementing docs/gui-plan.md in port/iokit-wasm/
XNUWasmDisplay.cpp, XNUWasmIOSurface.cpp, XNUWasmHID.cpp (+ guiprobe test program),
building to work/bi-gui with work/gui-*.img; its changes to host/kernel.mjs,
wasm_dt.c, hfs-rootown, make-disk.sh, run.mjs were uncommitted at handoff: review and
commit them (or check `git status`) before starting new GUI work.

## GUI stage 1: display, IOSurfaceRoot, IOHIDSystem stand-in (2026-11-29, afternoon)
Done (commit 48e1752; docs/gui-plan.md is the map):
- port/iokit-wasm/XNUWasmDisplay.cpp: /arm-io/gpu (wasm_dt.c, compatible
  paravirtualizedgraphics,gpu), AppleParavirtGPU (DisplayPortCount 1),
  AppleParavirtDisplay : IOMobileFramebuffer (TimingElements/ColorElements as
  dictionaries shaped like this Mac's `ioreg -c IOMobileFramebufferShim`), the
  user client (swap begin/end/wait, notifications via the IOConnectSetNotificationPort
  port with {callback, refcon, type} from selector 0x48, size, digital-out 1...).
  Scanout: 1024x768 BGRA in kernel memory (boot-arg wasm_fb=WxH); a swap copies
  layer 0's IOSurface into it and calls xnu_host.fb_present(ptr, w, h, stride).
  Node: `XNU_FB=work/x.ppm` (run.mjs; at most once a second + the last frame).
  Browser: createKernel's `fb` callback exists; web/worker.mjs does not use it yet.
- XNUWasmIOSurface.cpp: IOSurfaceRoot from IOSurface.framework's own code.
  Selector 0xd (connect) must return a 0x28-byte struct with u16 1 at +0x22
  (else the framework closes the connection: IOSurfaceCreate just fails); +0/+4
  alignment masks, +8/+0x10/+0x18 property maxima. Create (0) / lookup (4, 0x22)
  answer the 0xc68-byte lock result (offsets from the IOSurfaceClientGet*
  accessors: client+0x70 = result); +0x08 must point to a readable page (seed at
  +0xc). Traps 2/3 lock/unlock (seed), 4/5 release, 0/1 use count.
- XNUWasmHID.cpp: IOHIDSystem whose user client hands out EvOffsets+EvGlobals
  (selector 0, map type 0). Not IOHIDFamily yet (no input events).
- Evidence: tests/darwin/gui/guiprobe.c (build on the Mac: see its header) run as
  a LaunchDaemon in a multi-user boot: surface create/draw, seed 1 -> 2, a child
  process looks the surface up by id and reads its pixels, Mach port round trip,
  raw IOMFB swap -> "xnu-wasm: display: first frame" and the PPM shows the
  guest's picture. `guiprobe fw` (IOMobileFramebufferOpen through the private
  framework) did not return within 4 minutes (its display population waits).
- tests/guests 5/5 on this kernel.
How to test: make the full image (`XNU_WASM_SIZE=24g ... make-disk.sh full`; 16g is
too small for full; ~17 GB allocated once expanded), add files with hdiutil
(owners off), then `hfs-rootown.mjs IMG --from 501:20` (new option: owners of
files added after the first run), boot clones. A LaunchDaemon plist with
StandardOutPath /dev/console is the easiest way to run probes (no shell needed).
Boot-args: wasm_fb_trace=1, wasm_iosurface_trace=1.
WindowServer, in order of what stopped it:
1. realpath() of its home (/var/empty missing): make-disk now creates it.
2. now: confstr(_CS_DARWIN_USER_TEMP_DIR) after seteuid(88) fails, so exit(1)
   before any IOKit call. dirhelper's log (OS_ACTIVITY_DT_MODE=1 in its plist):
   "mbr_uid_to_uuid returned 5, uid=88" (also 65, 205, 282): opendirectoryd's
   membership service fails for every non-root uid (root's UUID is built in).
   Same family as "getpwuid(0) fails". opendirectoryd also could not create
   /Library/Preferences/OpenDirectory/* (no /Library/Preferences on the image:
   make-disk now creates it; membership still EIO after that).
   `_windowserver` LaunchDaemons also fail posix_spawn with EACCES (xpcproxy).
Also: make-disk copies the OS cryptex's extra dylibs to /System/Cryptexes/OS
(loginwindow needs /usr/lib/libLaunchServicesSupport.dylib; untested in a full
make-disk run, done by hand on work/gui-full.img).
Next: (1) membership: run opendirectoryd with the user trace on a mbr call
(`perl -e '$>=88; system "getconf DARWIN_USER_TEMP_DIR"'` as in the guiprobe
plist), find which request returns the error; (2) then WindowServer reaches
IOHIDSystem/IOSurface/IOMFB (plan rows 3-7); (3) Metal: Metal.framework calls
`initWithAcceleratorPort:` on the plugin's MetalPluginClassName; spike a stub
plugin (plan 4B) plus an IOAccelerator registry node; (4) IOHIDFamily pinned in
setup.sh for real input; (5) web/worker.mjs: forward fb frames to a canvas.

## Handoff update (2026-11-29 ~12:45): TODO.md is the full blocker list
- Found: launchd keeps the ports of services whose daemon never checks in, so callers
  wait forever. networksetup -> logd -> com.apple.iohideventsystem (WindowServer's;
  the cli image now carries WindowServer's binary, it fails without a display). Fix in
  progress: drop plists with missing programs + GUI-only daemons on the cli image
  (work/mu28.txt tests it from single-user). Method that found it: user trace
  (`wasm_user_trace=1 wasm_user_trace_name=X`) gives "receiver pid N, its name 0x..";
  save `launchctl dumpstate` to /var/root, `sync`, mount the throwaway clone on the host
  (bash for loops; zsh does not split words) and grep the name: the endpoint is the
  service.
- configd logs under launchd only with `-d -v` in its ProgramArguments (and
  StandardErrorPath); even then InterfaceNamer/IPMonitor are quiet.
- GUI agent (commits 48e1752, c527004): IOSurfaceRoot, IOMobileFramebuffer display,
  IOHIDSystem stand-in, /arm-io/gpu node, xnu_host.fb_present, XNU_FB=file.ppm in
  run.mjs; a guest probe's frame reached the host (work/gui-fb.png). WindowServer stops
  at its temp dir: mbr_uid_to_uuid fails for non-root uids (TODO Blocker 2).
- Live site is behind main; redeploy steps in TODO.md.
- Iteration speed: each boot is 2-6 minutes; image clones (`cp -c`) are instant and the
  kernel rebuild is ~10 s, so the boot is the cost: a post-boot snapshot would be the
  biggest speedup (TODO "Faster iteration").

## Crash causes, logd up, the data-below-the-kernel bug (2026-11-29, ~13:30)
Method (fast, use it first): every crashing process now prints
`xnu-wasm: crash: pid N (name) signal S exception E code C subcode A pc P lr L
(cache slide X)` plus `xnu-wasm: crash: bt ...` (fp chain), patch 0028. Boot with
`-disable_aslr`: the cache slide is 0 and main executables load at 0x100000000,
so `work/bin/cache-sym ADDR...` (tools/xnu-node/cache-sym.c, this Mac's cache)
and `lldb --batch -o "dis -s A -e B" /usr/libexec/X` read the pcs directly.
User trace now prints each traced syscall's result (`-> x0 V` / `-> error E`)
and wasm_user_trace_name takes a comma list. Single-user boots on the base
image with XNU_DISK_RO=1 take ~2 s: test kernel-side questions there first
(perl's syscall() reaches any syscall: work/oidprobe.pl); multi-user ~2.5 min.
run.mjs: `xnu-wasm# ` counts as a prompt anywhere (daemon logs right after the
prompt used to stall --input); console lines in multi-user get garbled when
long: keep --input lines short (heredocs do not work: "> " is not a prompt).
Fixed:
- **logd ran never** (so os_log, `log show`, every daemon's own log): libtrace's
  `_os_trace_get_boot_uuid_slow` brk'd: `sysctlbyname(kern.bootsessionuuid)`
  ENOENT in multi-user. Root cause: wasm-ld's default --global-base 1024 put
  ~15 KiB of strings below VM_MIN_KERNEL_ADDRESS (0x4000); copyout() of those
  panicked (`sysctl -a` at kern.proc.tty's name "tty" = 0x6c6) and name lookups
  failed. stub_link.sh links with --global-base=16384. logd now stays up
  (`log show` still says "Connection to logd failed": next).
- AirPlayXPCHelper crash-looped: libxpc's amfi_launch_constraint_matches_process
  is `__mac_syscall("AMFI", 102, {token, lwcr, size, result, size})`; ENOTSUP
  left the caller's zeroed result = AICMR_MATCH while it returned "no match",
  and libxpc asserts they agree. wasm_amfi.c answers 102 with "match".
Crash causes still open (cli image, multi-user):
- securityd: abort() (bt shows only abort; symbolize its 0x1000xxxxx frame).
- syspolicyd: CloudKit ObjC exception; Installer Progress: HIServices
  _RegisterApplication (needs WindowServer); both GUI/cloud: drop on cli.
- amfid: dispatch_sync on a nil queue (its service object never set up; no
  AMFI kext): drop on cli or stand in.
- warmd/kmutil: brk (kernel collections); containermanagerd_system SIGSEGV.
- opendirectoryd membership: dsmemberutil's XPC pipe message ('w00t') to
  opendirectoryd gets a reply, so it answers with the error itself: read its
  log now that logd runs.
- (~14:00) **securityd runs**: it aborted at start ("load cssm failed:
  -2147413737" = CSSMERR_DL_DATASTORE_DOESNOT_EXIST): macOS ships the MDS
  databases prebuilt in Security.framework/Resources (mdsDirectory.db,
  mdsObject.db, *.mds, *.mdsinfo), which the cli image's framework data copy
  skipped. make-disk copies *.db/*.mds/*.mdsinfo (+332 KiB). Tested by
  injecting them: "CSSM ready", `security list-keychains` answers.
  How the cause was found: the plist trick for any daemon's own log (prep
  step: `plutil -insert EnvironmentVariables.OS_ACTIVITY_DT_MODE -string 1
  P; plutil -insert StandardErrorPath -string /dev/console P`), then the user
  trace's paths + results (`-> error 0x2` on the .db).
  tools/xnu-node/inject-lines.sh FILES... > lines: host files into the guest
  through --input (base64 echo lines; ~190 lines for 20 small files, 7 s).
  Getting files out: `tar czf - X | base64` on the console, decode the
  run.mjs log (~20 KB/s); the guest's tracev3 store is readable with
  `strings` for %s arguments (the host's `log show` rejects the archive).
- (~14:20) **XPC peers, membership, networksetup work in multi-user.**
  - patch 0030: libxpc refused every new peer of a launchd service ("Bogus
    check-in attempt. Ignoring.", opendirectoryd and others): it accepts
    mach_port_is_connection_for_service only with 0 or KERN_INVALID_CAPABILITY,
    and ours said KERN_NOT_SUPPORTED (no Sandbox kext = no message filter).
    After it: `dsmemberutil getuuid -u 88` answers, `id _windowserver` lists
    groups (TODO Blocker 2), `networksetup -listallhardwareports` lists en0.
  - patch 0031: kalloc arrays from the VM decoded as zone arrays (bit 47 is a
    kernel address's sign bit on arm64, clear here): count 0, and
    ipc_entry_grow_table ran off the end of memory ("memory access out of
    bounds" in ipc_space_rand_freelist) once a port table grew.
  - patch 0032: compressor WKdm-only (hybrid fell to the missing LZ4).
  - make-disk / web/multiuser-prep.sh: bundles' top-level symlinks
    (Frameworks, Resources, ...) had become real directories: dlopen of
    CoreServices.framework/Frameworks/FSEvents.framework/FSEvents failed,
    cfprefsd called a NULL FSEventStreamCreate.
  Still open in multi-user: DNS (scutil --dns empty, curl by name times out,
  net tx 0: no DHCP yet), UserEventAgent x12, nehelper EXC_GUARD, mds/distnoted
  brk, amfid, syspolicyd. Test files: work/mu-prep2.txt (prep incl. MDS files
  and the relink), work/mu43.txt (probes).

## Containers: Postgres native, QEMU TCG nested Linux (containers fork, 2026-11-29 ~15:20)
- **Postgres 19 runs** (tests/macos case `postgres`, opt-in, on a cp -c clone): zonky's
  embedded-postgres-binaries darwin-arm64v8 jar (Maven Central, 74 MB, self-contained,
  no psql) fetched over HTTPS in single-user; initdb as _postgres (perl setuid wrapper);
  pg_ctl start; SQL over TCP 127.0.0.1:5432 with a tiny perl wire client. Times: fetch
  3.9 s, untar 25 s, initdb 20 s, `select 1+1` 1.6 s, 100k-row insert+sum 4.9 s.
- **Loopback TCP was dead** for every grant-all process: NECP drops loopback traffic of
  tasks with `com.apple.developer.media-device-discovery-extension`
  (necp_task_has_loopback_drop_entitlement; `sysctl net.necp.drop_loopback_count`
  counts it). Needs adding to wasm_amfi.c's never-granted list (main agent's file);
  verified with a private build: nc and Postgres over 127.0.0.1 work.
- User-space JIT works in the guest (tests/darwin/probes/jitprobe.c: MAP_JIT +
  pthread_jit_write_protect_np + rewrite-and-rerun, and RW->RX mprotect).
- **QEMU TCG in the guest boots Linux**: Homebrew's qemu 11.1.3 + its dylib closure
  (keep each keg's lib/*.dylib symlinks; share/qemu/*.rom, else "failed to find
  romfile efi-virtio.rom") served from the host (10.0.2.2 = host 127.0.0.1 in run.mjs
  --net), Alpine 3.22 netboot vmlinuz/initramfs-virt: `Run /init` at 121 s Linux
  time vs 2.07 s under host TCG (~60x slower: emulation in emulation). Docker on top
  not tried (minutes-to-hours at this speed); docs/hypervisor-plan.md is the fast path.
- Oddity: a shell `for ...; sleep 15` loop polling a log while qemu ran in the
  background stalled with the whole guest idle (3 % host CPU); qemu in the foreground
  with a `(sleep N; kill) &` guard was fine. Not chased.

## Parallel session: WindowServer composites (2026-11-29, ~14:30-16:20)
Forks (each with its own work/bi-<name> build dir, clones only, commits by
pathspec) landed in parallel; main agent integrates and numbers XNU patches.
- Snapshot: run.mjs --snapshot-save/--snapshot-load (resume ~1 s; tied to the
  kernel build that made it; disk restored by cp -c). JIT bug fixed (033ad7c).
- Metal: XnuCpuMetal (xnulinux, metal2vulkan + lavapipe) relabeled arm64e
  (kwemu PAC = NOP), chained fixups; IOAccelerator in XNUWasmAccelerator.cpp;
  MTLCreateSystemDefaultDevice works (tests/darwin/probes/metalprobe.m);
  tools/xnu-gpu/stage.sh puts it on an image; make-disk installs it if built.
- Host fast path prototype: gpu/metal2webgpu (AirWgsl AGPL: owner's call).
- Networking multi-user: user timers never fired (CNTVCT = instruction count):
  patch 0035 (mach_absolute_time trap) + patches/kwemu/0004 (host counter).
- Kernel core: pmap_protect(NONE) removes mappings (alias panic); LZ4 in C
  (patch 0034); XNU_DRAM_MIB up to 2048 (8 GiB: branch wasm-16g-va, needs a
  full object rebuild).
- Crash-loopers: CS_SIGNED via a signature hook (entitlement queries work),
  device-tree /product + /chosen (libimage4), framework PlugIns/XPC services.
- Display in the page (fb.spec), input page -> kernel -> tools/guest/xnu-inputd
  (CGEventPost; IOHIDFamily's struct layouts are not public for macOS 26).
- Containers: Postgres native (tests/macos postgres); QEMU TCG boots Alpine
  (~60x slower than host); docs/hypervisor-plan.md (hv_trap -5, 3-5 weeks).
WindowServer, in order of what stopped it (main agent):
1. work_interval_create EPERM (_windowserver): AMFI policy mpo_priv_grant.
2. Deadlock in WSInitialize: createSessionWithOwner -> CGSMouseStateCreate ->
   NXClickTime -> IOHIDGetParameter on NXOpenEventStatus's handle: it opens
   "IOService:/IOResources/IOHIDSystem" (ours was on the platform node),
   needs IOConnectGetService (IOUserClient::getService default NULL) and reads
   HIDParameters; else it asks the HID event system WindowServer creates
   only afterwards (its own com.apple.iohideventsystem, still held by launchd).
3. Now: CompositorMetal -> CA::OGL renderer on XnuCpuMetal; kwemu lacks
   FEAT_FP16 (FMOV Hd,#imm in CA::OGL::prepare_layer_image): ISA fork.
Tools: sysctl kern.wasm_ustack=PID (all threads' user stacks; `sample` takes
minutes to symbolicate), work/bin/cache-sym, `log stream` works in multi-user
(not `log show`), plist trick OS_ACTIVITY_DT_MODE + StandardErrorPath.
Images: work/macos-full-gpu.img = full + Metal bundle + desktop dirs
(HIDPlugins, CoreImage, ...) + desktop user xnu (autologin) + xnu-inputd;
boot it with XNU_DRAM_MIB=2048.
- (~16:45) Open: `dscl . -authonly xnu xnu` (and so likely loginwindow's
  autologin) hangs in CFOpenDirectory ODNodeCreateWithNameAndOptions ->
  transaction_simple: dscl's XPC pipe message to opendirectoryd's API port
  ('w00t' to pid 73) is answered, then its message to a per-connection port
  (id 0x10000000, receiver opendirectoryd name 0x1438b) never gets a reply.
  libinfo/membership RPCs work. Next: opendirectoryd's stacks
  (kern.wasm_ustack) while dscl waits; its log for the node-open request.
  Forks at the stop: ISA (kwemu FP16 + coverage scan; WindowServer dies on
  FMOV Hd,#imm), crash-loopers (CS_SIGNED root cause; hook disabled 5a6c551),
  perf (EL0 timebase back on). GPU fast path landed (61e4787: Metal on host
  WebGPU via Dawn in Node, 57x lavapipe; browser untested).

## The guest's Metal on the page's WebGPU (GPU fork, 2026-11-29 ~17:30-18:00)
- ?gpu=1 works in Chrome: tests/browser/gpu.spec.mjs (headless Chrome 159,
  navigator.gpu in the kernel's Worker, AirWgsl wasm from /gpu/) boots the
  staged full image single-user and runs metalprobe (fill, clear, compute
  correct) and metalbench (pixels = the Mac's own Metal). Nothing in
  host/gpu.mjs needed changing for the browser itself.
- ?direct=1 (web/worker.mjs fileDisk): a raw image is read where it is
  (FileReaderSync on the picked File), writes in a RAM overlay: the 24 GB
  image boots to the prompt in 7-8 s with no OPFS copy (disk here is too
  full for one). Good for tests and read-mostly boots.
- Frame time 9 ms -> 0.44-0.56 ms (Node 0.70): batches replayed only at the
  kernel loop's next yield (every ~8 ms). Now a batch without readbacks runs
  and submits inside the doorbell call; readback batches go through the
  event loop and the loop yields on every switch while one is pending
  (gpu.busy(), host/kernel.mjs). tests/gpu/replay.test.mjs 4/4; boot, fb,
  input browser specs 7/7.
- Not done: WindowServer on this path. It still dies in QuartzCore's CPU code
  (FMOV Hd,#imm, the ISA fork's kwemu FP16) before using the GPU; the image
  for it is macos-full-gpu.img + stage-host-backend.sh (the host backend
  replaces lavapipe in the same bundle). Then the compositor's IOSurfaces
  need to reach the display scanout (onFrame in host/gpu.mjs is unused).

## kwemu ISA: FP16 and the rest of Apple's arm64e user code (ISA fork, 2026-11-29 ~17:30-18:00)
- patches/kwemu/0006 (on 0001-0005; applied in work/unkernel, kwemu-jit.o rebuilt):
  FEAT_FP16 scalar + vector (halves widened to f32 in software, no compiler-rt),
  FCMA, BF16, I8MM, RDM, FHM, FRINTTS, JSCVT, CSSC, HBC (new src/a64/simd_ext.zig).
  host/sysregs.mjs's ID_AA64ISAR0/1/2 + PFR0 now claim exactly that, so
  hw.optional.arm.* = what kwemu runs (FEAT_FP16, BF16, I8MM, CSSC... = 1; SME,
  SVE, MTE, PAuth, FlagM, SB, DPB, LSE2, DIT = 0).
- tests/darwin/probes/isaprobe.c (tools/xnu-isa/gen-isaprobe.py): 262 classes
  over edge inputs x 7 FPCR settings; `tools/xnu-isa/guest-probe.sh
  work/bi-isa/xnu.wasm` (single-user, 12 s): **all 262 match the Mac**.
- tools/xnu-isa/coverage.sh: every distinct word of the GUI path's frameworks on
  this Mac (AppKit, QuartzCore, SkyLight, Metal, CoreImage, Accelerate, ... 9.0 M
  distinct) through kwemu-a64-classify: ILLEGAL 0.68 % of occurrences, all SVE/SME
  (Accelerate/BNNS, gated by FEAT_SME = 0), udf/undecodable data, MTE in
  libmalloc (gated), impl-defined mrs/msr; nothing else above a handful of words.
- zig build test: 192/202 (3 failures are pre-existing with 0003-0005: crypto
  "implemented features" expects kw_cpu_init to enable PAUTH_NOP; "what EL0 may
  not do" and the LSE ID-register test predate the counter/PAuth patches).
  Without qemu-aarch64 the e2e comparison checks exit statuses only.
- **WindowServer (macos-full-gpu.img clone, multi-user, XNU_DRAM_MIB=2048) is past
  FMOV**: no illegal instruction in the boot; it ran ~1 min of CPU compositing
  with loginwindow up, then died SIGTRAP in libmalloc:
  `_xzm_reclaim_mark_free_locked -> _xzm_reclaim_force_sync`: 
  mach_vm_reclaim_ring_flush() returned an error -> brk (cold.2). The kernel's
  deferred-reclaim ring (vm_reclaim.c, mach_vm_deferred_reclamation_buffer_*)
  needs to work here (or libmalloc told not to use it). Frames below it are in
  the XnuCpuMetal bundle (lavapipe) freeing memory.

## Frames on screen from the host GPU (GPU fork, 2026-11-29 ~17:45-18:15)
- tests/darwin/probes/metalscanout.m does WindowServer's frame loop without
  the compositing: Metal into IOSurface textures, IOMobileFramebuffer swaps.
- The display asks the host before copying a swap's surface
  (xnu_host.fb_present_surface, XNUWasmDisplay.cpp; kernel rebuilt in
  work/bi-gfx): host/gpu.mjs presents the texture behind it on the page's
  WebGPU canvas (#gpuscreen, OffscreenCanvas in the Worker) or as Node's
  XNU_FB=*.png (run.mjs writes PNG now; the last frame is flushed at exit).
- Found on the way: XnuCpuMetal syncs IOSurface textures with whole-texture
  getBytes/replaceRegion, which the host backend bounced through its arena;
  now in place when the memory is host-contiguous (m2w_guest.c), which also
  tells the host the surface <-> texture mapping. After the first present
  those readbacks are skipped: render 2.8 -> 0.8 ms, swap 0.38 -> 0.1 ms.
- Tests: tests/gpu/scanout.test.mjs (Node) 7/7, tests/browser/gpu.spec.mjs
  (canvas pixels) passes; boot/fb/input specs 7/7, replay 4/4.
- Caveat: the work/bi-gfx kernel was linked from the work/xnu tree as it
  stood, including other forks' uncommitted kern_cs.c/kern_proc.c/
  machine_routines.c edits. WindowServer itself still needs FP16 kwemu.

## WindowServer past the reclaim trap: first real UI on the display (ISA fork, 2026-11-29 ~18:00-18:35)
- WindowServer's SIGTRAP in libmalloc (`_xzm_reclaim_force_sync`) was a MIG
  shape mismatch, not vm_reclaim logic: `tests/darwin/probes/reclaimprobe.c` in
  single-user (seconds) got 0xfffffed4 = MIG_TYPE_ERROR from
  mach_vm_deferred_reclamation_buffer_flush. This Mac's libsystem_kernel
  (macOS 26.6) has xnu-12377.121.6's interface: flush/resize reply with a second
  out (next_deadline: 52-byte reply, ours was 44), the ring has
  next_sample_deadline_abs at 0x40 (head/busy/tail at 0x58/0x60/0x68, entries at
  0x80; read off the Mac's mach_vm_reclaim_try_enter), allocate returns a
  deadline, trap 63 takes the deadline's address. patches/xnu/0039 backports
  exactly that (layout + trap under __wasm__; .defs unconditional, MIG's cpp has
  no __wasm__); MIG regenerated (tools/xnu-gen/gen_mig.py), boot-iter.sh now
  compiles mach_vm_server.c with the port. Lesson: any MIG/trap the Mac's user
  space calls may be newer than xnu-12377.1.9: diff against the newest
  apple-oss-distributions/xnu tag (12377.121.6) first.
- reclaimprobe: same output as the Mac (flush 0, 4194304 B reclaimed); `stress
  300` (malloc/free 1 KiB-6 MiB with contents checked while the kernel reclaims
  and malloc reuses) = 0 corrupted blocks, byte counts identical to the Mac's.
- launchd's later heap corruption ("asking for start of chunk with invalid
  kind", initproc exit panic) also happened with vm_reclaim_enabled=0 (a boot-arg
  that works: allocate -> NOT_SUPPORTED), so not reclaim: the kernel fork's VM
  pressure fix (wasm_pmap.c/wasm_disk.c, 0038) cures it; with their tree
  launchd survived the whole run.
- **macos-full-gpu.img clone + /System/Volumes/VM, multi-user, 2 GiB, kernel at
  0039 + the kernel fork's tree: WindowServer composites real UI**: "display:
  first frame", then a SecurityAgent dialog "Unapproved caller. SecurityAgent may
  only be invoked by Apple software." with the wait cursor (work/gui-securityagent.png),
  ~6 min after boot, WindowServer at 3:41 CPU (lavapipe), loginwindow up, no
  crashes of either. Next stop: that dialog = SecurityAgent's code-signing check
  of its caller (authd/authorizationhost, "anchor apple") fails: dynamic code
  validity (csops status: CS_VALID/platform flags without AMFI) is the likely gap.
- WindowServer's log on the console: plist trick on
  com.apple.WindowServer.plist (EnvironmentVariables.OS_ACTIVITY_DT_MODE=1,
  StandardErrorPath=/dev/console) in a single-user prep boot on the clone.

## WindowServer on the host GPU (GPU fork, 2026-11-29 ~18:15-18:40)
- work/bi-gfx = GPU driver + FP16 kwemu (its kwemu.wasm is byte-identical to the
  ISA fork's; relinked from work/unkernel after 0006).
- IOSurface CPU access vs scanout textures (1e84182): XnuCpuMetal already
  re-uploads a surface whose seed changed, and copies its texture back under a
  write lock after each command buffer. The host makes read locks wait for a
  read-back of a GPU-newer texture; write locks are lazy; a write unlock with no
  plugin copy in between diffs memory against a shadow taken when it went stale
  and merges the CPU's texels over the GPU's (metalscanout checks all three).
- What stopped WindowServer, in order (124361a):
  1. "Metal failed to load library": QuartzCore's default.metallib is 160 MB,
     the arena 64 MiB: metallibs over 8 MiB now go in pieces (LIBRARY_DATA).
  2. AirWgsl static_init on ogl_metal_uber: function constants were dropped;
     now passed to AirWgsl's entry point.
  3. CompositorMetal::SubmitSharedEvent: IOSurfaceSharedEventGetMachPort ->
     [device newSharedEventWithMachPort:] -> encodeSignalEvent -> commit. Kernel
     IOSurfaceSharedEvent (0x24/0x26, traps 6/7, listeners 0x27/0x28: ABI read
     from IOSurface.framework); the plugin's device and shared events get
     newSharedEventWithMachPort:/eventPort at runtime from m2w_guest.c; IOMFB
     SwapEnd waits on/signals the swap's events (rec = fb object + 0x18).
- Now: WindowServer composites and swaps frames (40 presents from the host GPU; 29 is
  the PNGs written; "2" was two textures; work/ws-first-frame-hostgpu.png: cursor +
  beachball on black), then aborts "Metal failed to build compute pipeline" (CA's variable
  blur, get_compute_pipeline; no plugin log: likely the function lookup).
  Shader refusals: function-constant predicate on a used fragment input
  (fixed_frag_lph_cph, x115), [[point_coord]] (x24), MTLPixelFormat 1 (A8Unorm).
  146 pipeline compiles took 47 s of host time: translations need a cache.
- Debug trick: WindowServer's NSException text via its launchd plist
  (EnvironmentVariables.OS_ACTIVITY_DT_MODE=1, StandardErrorPath=/dev/console)
  on the staged image before the first boot.

## Kernel fork: memory pressure, loud lies, facts scan (2026-11-29, ~17:30-19:10)
- **launchd's heap corruption was a pmap bug, not the missing swap dir.** Multi-user
  boots trapped in libmalloc's xzone freelist in logd, notifyd and launchd at the same
  moment (~3 min, initproc exit panic) with or without the swap dir, the EL0 timebase,
  the ISA sysregs or CS_SIGNED (bisected by boot-arg/host copies). Single-user repro
  in 2 min: memprobe 1000 MiB, then any exec: dyld "mapped cache does not contain
  dynamic config data". Cause: wasm_pmap.c never counted a kernel mapping's writes,
  so the shared region's fd==-1 page (dyld's dynamic config, copyin'd through a kernel
  mapping; vm_fault sets no vmp_dirty for zero-fill pages) looked clean and the
  pageout daemon freed it. Fix: kernel_enter with VM_PROT_WRITE sets VM_MEM_MODIFIED;
  clearing MODIFIED write-protects the page's user mappings (kwemu sets no dirty bits).
  wasm_cs_signed=1 (CS_SIGNED for all) no longer corrupts launchd (19-min run).
- Then, with swap actually used: AES-XTS missing (patch 0038: swap unencrypted), the
  disk driver's buf_map gave compressor pages a second kernel address (wasm_disk.c:
  UPL bufs go page by page to phystokv), vm_tag_bt walked a frame chain that wasm
  does not have (patch 0040, OOB in hfs_vnop_pageout).
- Patches 0036 csops entitlement queries without CS_SIGNED (csproc_get_blob_any),
  0037 EL0 timebase on again (boot-arg wasm_el0_timebase=0 for the trap): matbench
  0.12 us vs 0.89 us per mach_absolute_time; timerprobe on time in both modes.
- tests/macos memory-pressure (single-user, ~65 s): RAM's worth of anonymous memory
  + a dirty 128 MiB MAP_SHARED file, every page verified twice, then exec.
- Open: multi-user `memprobe 1100` (past RAM + compressor) makes no progress at
  100 % CPU (swap files exist, the image stops growing); single-user never begins
  swapping (compressor_exhausted, jetsam finds nothing). Next: why the swapper
  does not run (vm_swapout_thread / c_swapout queue) and what spins.
- **Loud lies** (patch 0041, port/bsd-wasm/wasm_unimpl.c): `xnu-wasm: unimpl: WHAT
  by pid N (name)` once per (what, process): MIG_BAD_ID ids, sysctl names/ENOENT,
  nosys syscalls, kern_invalid traps, IOKit kIOReturnUnsupported, Sandbox/Quarantine/
  AMFI calls answered without work. First findings: hw.ephemeral_storage,
  security.mac.img4/.sandbox, kern.bootuuid, kern.monotonicclock_usecs, hw.perflevel1.*
  (hw.nperflevels says 2 in sysctl -a enumeration), Sandbox call 2 for every process.
- **tools/xnu-facts/guest-scan.sh KERNEL.wasm** (~40 s): this Mac vs the guest —
  538 sysctls missing (kern.prng, vm.compressor.*, security.mac.amfi.*, kern.hv*,
  kern.bootuuid, hibernate*), value diffs (kern.osrelease 25.0.0 vs 25.6.0, hw.optional
  FEAT_*), 406 IORegistry classes missing, missing properties (IOPlatformExpertDevice
  IOPlatformSerialNumber/model-number, IOResources AKS*/SEP keys, IOPMrootDomain).
  Output in work/facts/ (local only: it has this Mac's serial numbers).
- Lesson: work/xnu is shared; `git commit --amend` there amended another fork's
  commit (fixed by rebuilding the commits with commit-tree). Never amend in work/xnu.

## OD authentication: the "hang" was an opendirectoryd crash (OD fork, 2026-11-29 ~17:30-19:40)
- `dscl . -authonly xnu xnu` never hung on a lost reply: every step was answered,
  just slowly (multi-user full image: load average ~80, lsd 1.5 CPU-minutes,
  crash loopers; node-open 2 s, the query 39 s, the whole command 7-10 min).
  The fatal part: with the right password, opendirectoryd **died** (SIGSEGV at 0)
  right after the hash check, launchd restarted it, dscl got eServerError
  (-14910, rc 62). Wrong passwords answered eDSAuthFailed normally.
- Root cause (crash bt + PlistFile.bundle disassembly): after a successful
  verify, PlistFile's post-authentication step ("add first user SEP credential",
  record type users) calls sepCredential_list_credentials -> 
  securetoken_helpers_list_unlockrecords(ctx), which does os_unfair_lock_lock(ctx)
  *before* its NULL check. ctx is NULL because securetoken_helpers_initialize
  needs, in order: libodaccesstoken's odaccesstoken_get_token_path (realpath +
  statfs, f_fstypename must be "apfs"), AppleKeyStore (aks_fv_get_verifier_size,
  aks_fv_get_access_token_size: the SEP's FileVault keybag), and an IOKit
  AppleAPFSVolume for the volume's BSD name, then APFSVolumeListUUIDsOfUnlockRecords
  (APFS fsctl). On a real macOS 26 Mac all three always exist (the root is always
  APFS; there is always a SEP or T2-less AKS), so Apple never hits a NULL context.
  Here none can be answered truthfully: the root is HFS+ (no APFS in the open
  sources), and there is no SEP. Claiming "apfs" in statfs would only move the
  failure into AKS/APFS fsctls (and lie to every statfs caller). So the fault is
  inside Apple's code under a condition a real Mac never reaches, and the fix is
  the smallest possible correction of that code: tools/guest/od-nullsafe-lock.c,
  interposed into opendirectoryd only (DYLD_INSERT_LIBRARIES in its plist; make-disk
  builds it). The functions behind the lock already handle NULL (no unlock records,
  "SEP credential not supported", ShadowHash result used).
  Verified: authonly rc 0, OD stays up, post-auth adds the SRP hash and rehashes
  (iterations 1000 -> 10000), the next authonly takes 4 s.
- Ruled out on the way (single-user probes, ~2 s boots): CommonCrypto SHA-1/256/512,
  MD5, HMAC, PBKDF2 (tests/darwin/probes-style probe vs this Mac: identical), AES
  ECB/CBC/GCM; the record's PBKDF2 hash (perl = python = OD); logind's kcpassword
  decode (same 11-byte key, XOR, NUL-terminated: our /etc/kcpassword decodes to "xnu").
- How to see OD's reasons: `log stream --level debug --predicate 'process ==
  "opendirectoryd"'` in the guest (OS_ACTIVITY_DT_MODE prints only default level;
  OS_ACTIVITY_MODE=debug and Logging/Subsystems plists did not change that).
- "Load failed: 5: Input/output error / Try running launchctl bootstrap" in every
  dscl's output comes from libxpc in dscl's process (cosmetic, not chased).
- dscl -passwd as root: eDSAuthPasswordQualityCheckFailed (UpdateSettingsTool sets
  global password policies: "xnu" is too short) - expected macOS behaviour.
- loginwindow after the fix (full image, bi-od kernel with FP16 kwemu: WindowServer and
  SecurityAgent no longer SIGILL): loginwindow stays up (one pid for the whole run,
  earlier runs crash-looped it every ~50 s). /etc/kcpassword is right: `sysadminctl
  -autologin set -userName xnu -password xnu` rewrites it byte-identical (it then
  fails SACSetAutoLoginPassword error 22 and UserCSFDESupport -69786: FileVault/SEP),
  and logind's SA_CopyAutologinPassword decodes it with the same 11-byte key. Open:
  in runs before the fix loginwindow's own ODRecordVerifyPassword for xnu failed
  (ShadowHash, not SEP, "Authentication not allowed by auth failure") while dscl's
  "xnu" passed on the same record; in the last run no loginwindow verify was seen at
  all; its last lookups are com.apple.dock.server (no Dock: no user session yet),
  com.apple.loginwindow (EPERM), and Installer Progress "still an active connection".
  Next: `log stream` loginwindow from its start (do_autologin_check, the authref
  password) to see which credential it verifies and what it waits on.

## Host-GPU shaders, structurally (GPU fork, 2026-11-29 ~18:40-19:45)
- Coverage scan (gpu/metal2webgpu/scan/scan.sh, like tools/xnu-isa): AirWgsl
  built natively over every function of all 296 metallib files on this Mac
  (5,216 libraries, 43,620 functions, 24,270 distinct), each compiled to WGSL
  that naga validates or refused with a tracked item, against the host
  device's real caps (hostcaps.mjs: Dawn's features, limits, WGSL language
  features, which the runtime now also passes). 1.5 min on this Mac.
  Report (scan/report-macos-26.6.txt): 9,226 -> 10,322 compiled after the
  fixes below; QuartzCore 135 -> 159/180, SkyLight 22 -> 30/31, CoreDisplay
  2 -> 3/4. CoreImage is 45/2218: its kernels are stitchable functions
  (family visible-stitchable, AirWgsl package S3, not registered) - the
  biggest gap left, not on WindowServer's path so far.
- AirWgsl gaps fixed, in the scan's order (patches/airwgsl/airwgsl-xnu-wasm-
  gaps.patch, on top of the macOS 26 patch): linear filtering and explicit
  mip levels by texel fetches (unnormalized coordinates, clampToZero:
  SkyLight's shadow blurs and scaling); macOS 26's read sampler
  (air.get_read_sampler, read_texture with a sampler and offset: 1,147
  functions); [[point_coord]] in variants that draw no points; inputs a
  function-constant predicate removes bound to zero; static initializers:
  constant-space globals are immutable outside them (calls no longer count
  as writers), so the uber shader's has_config folds (QuartzCore's
  fixed_frag_*: 26,585 -> 177 canonical lines with CA's real constants).
  A8Unorm maps to r8unorm (AirWgsl reads it as (0,0,0,r)).
- Runtime: persistent translation cache (key = translator build + request
  incl. constants/bindings + AIR bytes; Node work/gpu-cache, page IndexedDB
  + ?gpucache= pack); in-process memo of shader modules and pipelines (a
  run made 835 compile requests, 791 repeats); request templates recorded
  (requests.jsonl: names, constants, bindings; no Apple bytes) and
  scan/pretranslate.mjs rebuilds them from the user's own metallibs at
  make-disk time with the same keys (3/3 of a WindowServer run, 0.3 s).
- WindowServer: 'failed to build compute pipeline' was the plugin lacking
  newComputePipelineStateWithDescriptor:error: (Metal's base class sends
  it to a nil compiler); then -[XcmComputeEncoder setImageblockWidth:height:]
  killed it: the guest now claims GPU families Apple1-3 (AirWgsl's device
  profile; Apple4+ made CA choose imageblock kernels), and any Metal method
  the plugin lacks is a logged no-op (m2w_guest.c catch-all) instead of an
  exception. ws9: one WindowServer in a 15 min run, 2 draws in all (why it stopped
  drawing was not looked at).
- Load note: 20+ run.mjs boots from other forks made multi-user boots 5x
  slower at times (one run never reached WindowServer in 600 s).
- (~19:55, 3018d75; corrected 2026-11-30, see the night section) The uber shader
  translates. ws10: the first WindowServer exited (0) after 119 s, a second ran to the
  end; 620 draws, 108 more refused (not drawn), 2 command buffers dropped by
  WebGPU validation. ws11: one WindowServer to the end, 317 draws, 36 refused, 2
  dropped. Frames on the display: 249 and 99 presents. That the uber shader draws
  the cursor was inferred, not shown (ws6 drew it with that shader refused). The
  family change (Mac1-2/Common1-3) has not run under WindowServer: ws12 never got there.

## Any host, any browser (any-host fork, 2026-11-29 ~19:00-20:00)
Owner: one macOS version (this Mac's 26.6), but the page must run in any browser
on any device. docs/any-host.md has the matrix, numbers and how-tos.
- web/compat.mjs: feature checks.
  - The page runs probePage().
  - probeInWorker() runs in a Worker that is thrown away.
  - plan() picks the kernel build; blockers get a clear message.
  - pickDram(): 512 MiB on Chromium devices reporting <= 2 GiB.
  - web/compat.html is a browser check for visitors.
  - host/kernel.mjs reads the kernel's VA top (vm_max_kernel_address) and clamps
    XNU_DRAM_MIB to fit (memoryLimitMiB if known).
- Safari 26.6's JSC has memory64 only behind a flag (the system `jsc` with
  --useWasmMemory64=1), so every iOS browser can't run a wasm64 kernel.
  - Fix: patches/xnu/0046 XNU_WASM_KVA_GIB (default 8). At 4: zone map 1 GiB VA,
    IOKit pageable 384 MiB, single-page kmem metadata populated once.
  - Then binaryen --memory64-lowering (tools/xnu-link/lower32.sh) gives
    xnu32.wasm/kwemu32.wasm.
  - Build: XNU_EXTRA_CFLAGS=-DXNU_WASM_KVA_GIB=4 XNU_EXTRA_REBUILD=port/kva4-rebuild.txt
    boot-iter.sh (new knobs), ~2 min.
  - Speed vs memory64 (corrected ~20:45: the first numbers here, 153 vs 3807 ms
    etc., were single runs at unrecorded load and overstated w64 up to 10x):
    3 alternating runs at load 9-14: mem_static boot Firefox 193-265 vs
    687-1064 ms, WebKit ~280 vs ~800, Chromium equal; macOS to a shell
    Firefox medians 4.5 vs 5.6 s, WebKit undecided.
  - The page loads it by default (?w32=0 or XNU_DRAM_MIB > 2048: memory64;
    automatic fallback when a build lacks xnu32.wasm); kwemu's JIT runs there
    too (cap_mem32).
  - tools/xnu-jsc/run.mjs boots it under this Mac's real Safari 26.6 engine
    (the system jsc shell): mem_static matches the Mac.
- Lazy disks (web/lazydisk.mjs), now the default:
  - What: a picked file or ?disk=URL (synchronous XHR + Range) read in place.
    A .dmg goes by its UDIF block table: only touched ~1 MiB chunks are inflated
    (fflate vendored in web/lib, sync), LRU 64 MiB.
  - Writes: 4 KiB overlay in OPFS (or memory).
  - Fallbacks: ?import=1 is the old import, ?direct=1 the old raw reader.
    OPFS failure (WebKit ephemeral contexts, private windows) falls back to in place.
  - Dev server: Range requests and --disks DIR.
  - Measured: the 3.8 GB cli .dmg boots single-user in 8.4-19 s in all three
    engines with no import; 233 MB fetched over HTTP. xnu.diskStats() reads
    counters from a SharedArrayBuffer (the Worker answers no messages while the
    kernel runs).
- Tests:
  - playwright.config.mjs XNU_BROWSERS (chromium, firefox, webkit, mobile, *-w64,
    all): boot cases 40/40.
  - CI builds the 32-bit kernel and runs Chromium/Firefox/WebKit + chromium-w64.
  - Scripts: compat-matrix.mjs, speed-matrix.mjs, macos-speed.mjs, lazy-speed.mjs.
- Lessons:
  - Growing a memory64 toward 16 GiB kills WebKit's page; toward 8 GiB it takes
    ~10 s and the reservation lingers (later boots killed). The memory probe is
    opt-in (?probe=memory).
  - Playwright's WebKit has no OPFS sync handles.
  - bash reads scripts as it runs: another fork editing boot-iter.sh mid-build
    broke a build (use a private copy for long builds).
- Part B, a disk without a Mac: docs/disk-from-ipsw.md; tools/ipsw/remote-zip.mjs
  reads the 19.8 GB 26.6.2 IPSW's zip directory and entries over range requests.
  - The CDN has no CORS, so a page needs a pass-through proxy.
  - OS and SystemOS images are AEA profile 1; the key comes from a public PEM via
    HPKE (blacktop/ipsw does this).
  - The AppOS cryptex is plain APFS.
  - Plan: AEA + APFS reader + an HFS+ writer, or a lazily synthesized HFS+, in
    JS: ~3 weeks for a Node CLI, 4-6 weeks for in-page.
- (any-host fork, ~20:10) The 32-bit build without its limits:
  - **JIT:** kwemu already had a memory64-lowered mode (`cap_mem32`), so
    host/kernel.mjs sets it when the kernel's memory is 32-bit.
  - **RAM:** patches/xnu/0047 lets the 4 GiB layout hold up to 2 GiB of RAM:
    zone map VA sized at boot (768 MiB above 1 GiB of RAM), IOKit pageable
    192 MiB. The host rewrites the compressor pool to 512 MiB there
    (XNU_COMPRESSOR_PAGES overrides).
  - **Tests:** XNU_DRAM_MIB=2048 on xnu32.wasm passes tests/macos shell-basics,
    tools and memory-pressure (0 bad words past RAM).
  - **Multi-memory:** not an option. Safari 26.6's JSC lacks it entirely, and C
    can't address a second memory.
  - **Device limits:** in docs/any-host.md. iOS WebContent has a soft jetsam
    limit near 1.5 GB, so the page keeps 1 GiB by default.
  - **JIT numbers, corrected ~20:45:** 6-11x on bench_static in every engine.
    No boot regression found: the first version of this bullet (slower Firefox
    and WebKit boots because each block is a module) came from single runs at
    load 60-80 and was never measured. Repeats at load 9-14 show no
    difference, the counter reads 0 compiles at the prompt, and compiling ~300
    blocks costs 0.1-0.4 s (1-2%) of a 10-60 s command mix. Nothing built
    against it; docs/any-host.md has the tables and the caveats (a busy
    machine, fixed run order).
  - **Page text:** leads with "drop a macOS disk image" plus the make-disk
    command; Mach-O is a developer note.

## Rebase onto xnu-12377.121.6 (rebase fork, 2026-11-29 ~18:40-20:10)
Why: the guest's user space is this Mac's 26.6; the kernel was xnu-12377.1.9
(26.0). Version skew already cost the WindowServer crash (deferred reclaim,
patch 0039). The host runs xnu-12377.161.14 (`uname -v`), unpublished; the
newest public tag is 12377.121.6 (closest). Owner: emulate one version (26.6).
Measured skew (tools/xnu-port/abidiff.sh WORKDIR OLD NEW; run it per new tag):
- 26.0 -> 121.6, in place (break the older side): deferred-reclaim replies
  (+next_deadline), ring offsets, trap 63 args 2->3; exception messages carry a
  UserAuditToken; processor_set_threads gone from the kernel server;
  mach_vm_offset_list_t 512->1024; vm.compressor_* sysctls became the
  vm.compressor.* node (host has vm.compressor.mode, not vm.compressor_mode).
- 26.0 -> 121.6, added (26.6's libsystem_kernel exports and calls them; our
  12377.1.9 answered MIG_BAD_ID): mach_vm_reallocate/vm_reallocate,
  thread_suspend2/resume2, mach_memory_info_redacted; comm page text gains
  the PFZ TPIDR_EL0 update (jump-table entry 2); new CAP bits (SME2p1, MTE*).
- 15.6 (11417.140.69) -> 26.0: additive at the call level (funmount 164, trap
  63, io_connect_map_shared_memory, memory_entry page counts).
State: staged, not switched. work/w121 = a W with its own xnu (branch wasm =
patches/xnu-121, numeric order verified to give the same tree), xnugen,
migcom, triage; build dir work/bi-121 (work/w121/rebuild.sh: incremental
objects + port + link; port built with work/w121/compat121.h, which defines
XNU_WASM_BASE_121). Full object build: 58 s (10 cores, loaded machine);
995/1003 wasm-clean.
New-base fixes: patches 0101-0104 (NEON typedefs, ipc_port size assert, the
new B-tree vm_map_store's NEON search, ledger templates vs __DATA_CONST);
port/ under XNU_WASM_BASE_121 (ledger API, boot_cpu_id, Shareable names,
corecrypto sha512, IOLib allocators, kext aliases); seed 256 bytes; comm page
regenerated; stub-defaults ml_device_is_prod_fused / x86_64 requirements.
Tests on bi-121 (frozen pre-HID boot-iter, work/w121/boot-iter-nohid.sh):
shell-basics, tools, net-basics, net-download (clone), net-apps: pass;
tests/guests 5/5; reclaimprobe identical to the Mac WITHOUT 0039 (natively).
CORRECTION (~20:50): an earlier version said memory-pressure hangs on both bases.
Not observed: it failed on bi-121 (300 s), but the old-base log compared
(work/bi-crash) passed in 56.5 s. With the 1 GiB compressor pool (7327684) it
passes on the new base (34 s). The passes above are from builds before the
HID/profile patches and the final series; reclaimprobe's stress mode never
completed on 121.6 (a stub, then a panic).
BLOCKER before switching: with the HID component built in (current
boot-iter), bi-121 never mounts root: IOKit queues a kext load for
"com.apple.iokit.IOHIDFamily" (kextlog=0xfff: "Recorded kext ... candidate for
inclusion in prelinked kernel", "queued load request to user space"), the
IOResources/IOBSD match never completes ("!BSD" after 30 s, HFS never starts,
"cannot mount root, errno = 19"). The old base with the same HID build never
requests that kext. Repro: BOOTITER=boot-iter.sh work/w121/rebuild.sh; then
XNU_BOOTARGS="io=0x1e kextlog=0xfff" XNU_DISK_RO=1 python3 tests/macos/run.py
work/bi-121 shell-basics. Not found yet: which dictionary carries that bundle
ID (no string in the kernel, IOHIDFamily's code, or our generated
personalities; IOPersonalityPublisher is set in OSKext's personality
publishing, OSKext.cpp ~15009).
Switch-over: tools/xnu-port/switch-to-121.sh --check (lists patches added or
changed since staging), then without --check when no one builds.

## HID fork: Apple's IOHIDFamily in the kernel (2026-11-29, ~18:30-20:10)
Structural input: no more side door (XNUWasmInput user client -> xnu-inputd ->
CGEventPost) or hand-made IOHIDSystem. Commits 4586825, fd48391, af426fd.
- IOHIDFamily-2238.120.5 (88 of the kext's 98 sources; the rest are closed:
  IOFastPath*, time sync, fast-path user client) is tri3.py's "hid" component.
  tools/xnu-hid/prepare.sh: header layout (IOKit/hid, hidsystem, hidevent,
  HIDDriverKit), Xcode's iig over the 3 .iig files (DriverKit SDK sysroot),
  personalities.py (the kext's own Info.plist personalities, CFBundleIdentifier
  __kernel__ so IOKit never asks kernelmanagerd for the kext). boot-iter.sh
  reruns it when its inputs change (a stale table broke the 121.6 base: HFS
  never matched, errno 19 at root).
- Closed headers, recovered structurally:
  * Event definitions (IOHIDEventTypes/StructDefs/MacroDefs/FieldDefs.h) are
    generated by Apple and unpublished since 2008.x; defs-macos26.py edits the
    1915.140.3 copies. tests/darwin/probes/hideventlayout.c measures the wire
    format in this Mac's IOKit.framework (IOHIDEventCreate + set each field +
    IOHIDEventCreateData, diff the bytes); layoutmodel.c runs the same
    experiment on the kernel's headers; check-layout.sh diffs them: 40 types,
    408 field probes identical (changes found: Collection usage fields,
    Digitizer roll/angle + 56 B, GameController bottom m1-m4, Pointer +16 B,
    Translation +12 B, HeartRate = type 43).
  * port/include/hid/IOHIDFamily_closed.h: private keys/usages, each tagged
    [kc] (string found in this Mac's arm64 kernelcache: IM4P -> lzfse ->
    strings), [known] or [name] (Apple-hardware-only paths).
- patches/IOHIDFamily/0001: 5 tablet/game-controller dispatchers with 17-27
  parameters are not virtual on wasm (binaryen fpcast-emu max 16).
- port/osfmk-wasm/wasm_kpi_locks.c: IOLockLock & co as functions (kexts bind
  them via config/IOKit.exports aliases; XNU has them only as macros).
- XNUWasmHIDDevice: composite keyboard (report 1, boot layout) + absolute
  pointer (report 2, QEMU usb-tablet style) polled from input_events every 8 ms;
  matched by IOHIDEventDriver (IOHIDFamily's "HID Keyboard Driver" plus our
  product personality: macOS 26 drives mice with the DriverKit dext).
- Test: tools/xnu-hid/guest-test.sh KERNEL (single-user, full-gpu clone,
  run.mjs XNU_INPUT_ON gates the events on the probe's "ready").
  Result: IOHIDEventDriver publishes HIDServiceSupport + IOHIDEventServiceUserClient;
  the host's "a", shift-"a" appear at the single-user prompt ("aA": device ->
  IOHIDEventDriver -> legacy keyboard nub -> the real IOHIDSystem -> console).
  Open: hidprobe's own IOHIDEventSystem (entitled like WindowServer; IOHIDEventServicePlugin loads) lists 0
  services, so nothing reaches user-space event clients yet.
  Corrections and cause (~21:00): hidprobe's IOServiceOpen('esuc') on
  IOHIDEventDriver = 0xe00002c2 (kIOReturnBadArgument): newUserClient's answer when
  initWithTask refuses the task. IOHIDFamily asks copyClientEntitlement(), which
  ends in wasm_amfi.c's wasm_copy_object_proc: always KERN_FAILURE (only boolean
  queries are granted), so signing the probe could not help. The real
  IOHIDSystem's IOHIDUserClient (WindowServer's IOServiceOpen type 0) has the same
  gate (com.apple.hid.system.server-access), so WindowServer cannot open it.
  4586825 removed the working IOHIDSystem stand-in with no multi-user boot
  behind it. No log shows WindowServer up, or a frame, on a kernel with IOHIDFamily;
  scratchpad/isa/ab1.log (first frame) ran the stand-in. Two
  user-space MIG ids in this section's work were first computed wrong (the open is
  2862 = 0xb2e). Fix not made here (wasm_amfi.c is the GUI lead's).

## Kernel fork: one machine profile, swap under overcommit (2026-11-29, ~19:15-20:15)
- **Machine profile** (port/include/xnu_wasm_profile.h; owner: one macOS version, a fixed
  synthetic identity, never the host's): VirtualMac2,1, what Virtualization.framework guests
  are (compatible VMA2MACOSAP/VirtualMac2,1/AppleVirtualPlatformARM, target-type VMA2MACOS,
  chip-id 0xFE00, board-id 0x20); macOS 26.6 (kern.osrelease 25.6.0, kern.version of the
  VMAPPLE kernel: port/bsd-wasm/wasm_version.c replaces newvers' version.c, which put the
  build user and path in kern.version). Synthetic serial ZXNUWASM01, ECID (IOPlatformUUID),
  boot volume group UUID (kern.bootuuid, apfsprebootuuid, bootobjectspath); /defaults
  vmm-present (kern.hv_vmm_present 1); kern.hv_support 0, security.mac.amfi.*/sandbox/qtn
  (wasm_profile_sysctl.c). XNUWasmPlatform uses IODTPlatformExpert's names (hw.target
  VMA2MACOSAP, hw.model/product VirtualMac2,1); patch 0045 matches it on
  AppleVirtualPlatformARM. Multi-user boots as before with it (DHCP, DNS, HTTPS 200).
- Facts scan before -> after: sysctls this Mac has and the guest lacks 538 -> 501,
  IORegistry classes 406 -> 397. The rest is mostly this Mac's hardware (a VZ guest lacks
  it too) or closed kexts (kern.prng 99, vm.compressor.* 78 = the rebase, vm.mte 52, APFS).
  The useful list is the boot log now: patch 0045 logs user-space IOKit lookups and matching
  notifications that match nothing (`IOKit lookup|wait ... (nothing matches)`). Ones a VZ
  guest has: IOMedia (diskarbitrationd waits), AppleKeyStore (launchd, powerd, bluetoothd),
  IOPMPowerSource (powerd), AppleVirtualPlatformARMPE (remoted), AppleVirtIOEntropy
  (prng_seedctl), IOGPU (runningboardd), IOEthernetInterface (remoted waits), BootPolicy,
  AppleImage4, AppleCredentialManager, IOHIDDevice/Interface (work/facts/mu-profile.log).
- **Swap overcommit hang**: host-side stack samples (an XNU_SAMPLE hook on the host's
  rsr64/abstime imports, in a scratch copy of host/) showed two kernel threads looping,
  vm_pageout_iothread_internal (vm_compressor_put -> memorystatus_respond_to_compressor_
  exhaustion) and vm_pageout_scan; host reads of the kernel's exported counters gave
  c_segment_count 6553 = c_segments_limit with 46k of 105k pages compressed. The pool
  (vm_compression_limit=32768 = 512 MiB, half the DRAM) filled before macOS's swap
  thresholds; neither thread blocks, and the compactor/swapper is woken only by
  vm_pageout_scan before it blocks. 1 GiB pool (wasm_init.c): single-user memprobe 1700 MiB
  in 11 s, multi-user memprobe 1100 MiB three times with swap in use (26 min),
  tests/macos memory-pressure 65 -> 21 s. 2 GiB (KVA past 4 GiB) panics at boot in
  vm_page_insert (not chased). boot-arg wasm_vmwatch=N prints the VM's state every N s
  (it starves with the VM threads: hence the host-side reads).

## Static trust cache, and corrections to 9d37d12 (GUI fork, 2026-11-29 ~20:40)
- Verified: make-disk's trust cache loads (8418 cdhashes, full image); csops
  status launchd 0x26004001, bash 0x26000001, ad-hoc 0x22000001; no "not in
  trust cache" from the shared region. docs/code-signing.md.
- **Corrections.** 9d37d12 says SecurityAgent's "Unapproved caller" dialog is
  gone: NOT established. In the boots after it loginwindow never ran (launchctl:
  runs = 0), so nothing called SecurityAgent. That the dialog tests platform
  status is an inference; measured is only that SecCode validity and "anchor
  apple" pass for authd, SecurityAgent and launchd with status 0x1 (multi-user,
  before the trust cache), so those are not what failed.
- Boots g2-g5 behind it were not controlled: one image reused across killed
  boots, plists rewritten from the host and left owned by 501:20 (hdiutil ignores
  owners; run hfs-rootown.mjs IMAGE --from 501:20 afterwards, a plain run changes
  nothing on an image it already fixed), launchd's console log missing from the
  first of them. So "no loginwindow" may be the trust cache, the image or the
  edits: an A/B on one clean base (wasm_cs_signed -1 / 0) is running.
- WindowServer can abort in WSSystemCanCompositeWithMetal (seen once, pid 104:
  no Metal device within its 30 s wait; no plugin output before it). Why is
  unknown; lavapipe's device took 8-62 s in single-user, the same with and
  without CS_SIGNED (2 runs each, noisy). Its later respawn is an inference from
  pids, except that one abort.
- opendirectoryd's DYLD_INSERT_LIBRARIES shim as a platform binary: untested (the
  run ended in its dscl under load ~65).

## The page is a Svelte site (UI fork, 2026-11-29 ~20:40)
- Source: web/ui (Svelte 5 + Vite 8); `cd web && npm install && npm run build` writes web/index.html,
  web/compat.html and web/assets/ (gitignored). The engine stays plain modules loaded at run time, unbundled:
  web/main.mjs is now startXnu({ screen, term, emit, mode }) with no DOM of its own (same window.xnu hooks, plus
  phase, ready, status); editing it, worker.mjs or host/ needs no rebuild. serve.mjs, build-site.sh, CI and the
  Playwright webServer build or check for the page. build-site.sh itself was only syntax-checked.
- Boot phases for the page: browser, kernel, disk, boot, ready/done/error. `ready` = a shell prompt at the end of
  the output ("localhost:/ root# "); a bare "$ " is not one (the single-user banner prints it: false "ready").
- In Shell mode the display stays hidden while it shows only the colour bars (first frame = baseline).
- Clear: OPFS handles of a just-terminated Worker stay locked for a moment: removeEntry retries.
- Tests (host load 20-60): boot + fb specs 24/24 on chromium, firefox, webkit, mobile (before the last UI fixes);
  6/6 chromium after them. input.spec fails with the IOHIDFamily kernel (it takes the events the spec expects
  queued, and the spec still has macOS key codes): same failure on the previous page. gpu/macos specs not run.

## The site build ships what its footer says (UI fork, 2026-11-29 ~21:10)
- deploy/build-site.sh builds the page (Vite into the output, web/ untouched) and gpu/airwgsl_js.wasm; the latter from
  the tree it publishes as /source/airwgsl-js-<rev>.tar.gz (gpu/metal2webgpu/airwgsl-js/source.sh: AirWgsl at the
  pinned commit, our patches applied, crates vendored, intrinsics.toml, build.sh, offline), paths remapped. 80 recorded
  requests translate byte for byte as with the old module (16 refused by both). Its hash differs, so caches and packs
  keyed by the old module do not carry over. License texts added: AGPL + NOTICE, crates, fflate, clsx, addon-fit, ours.
- It now stops when a served module holds $HOME: xnu.wasm and xnu32.wasm do (247 strings each: the kernel build's
  source paths; needs -ffile-prefix-map). XNU_SITE_ALLOW_PATHS=1 is for local tests only.
- The page: choosing a file only selects it; Boot starts it (tests/browser/ui.spec.mjs). #file stays the test hook.
- Not done: a deploy, wrangler, the Pages Function in Cloudflare's own runtime, Firefox/WebKit on these changes.

## Multi-user load: where the time goes (perf fork, 2026-11-29 ~19:50-21:15, stopped by the coordinator)
Setup: clones of work/isa-ws.img (mtime 20:24; the first run's clone is older), 2 GiB,
`vm_compression_limit=32768` (the 65536 default panicked at boot with 2 GiB in the tree of
19:51: vm_page_insert_internal from kmem_init; not looked at since), kernel built 19:51-20:02
from the shared tree BEFORE the 12377.121.6 switch. The Mac was shared: the 1-min load
average (10 cores) is in [] next to each number; wall time is not comparable across rows.
New counters: `XNU_KW_STATS=1` prints at exit host CPU time, real sleeps, virtual-clock
skips, and (kwemu built `-Dkwemu-stats=true`, `KWEMU_O=` for boot-iter.sh) interpreted/
compiled instructions, decodes, page walks and why code ran outside the JIT.
(Every multi-user number in this section predates eaf2fe9: kwemu's stack lay over kernel
constants then, so none of them supports a speed claim.)
Established (each seen in every run it applies to):
- **The guest is CPU-bound, not waiting**: 0.0 s of real-time sleep in four multi-user runs
  (86-1200 s), virtual-clock skips 26-30 s in each. The "load ~80" is real runnable threads on one CPU:
  guest load average 92/61/30 at guest uptime 7 min [90], 68 at 15 min [37], 65 at 19 min [13].
- 25-30 % of user instructions are interpreted, the rest compiled, in 4 multi-user runs
  (8.9-45.9 G instructions); 12.5-12.9 % in the single-user bench. CORRECTED 21:35: this said
  60 % (and 16.7-82.2 G). The report took `block_insns` for interpreted instructions; it counts the
  first pass of every block entered, compiled or not. Now from the per-reason counters, and
  checked: 3559818049 against kwemu's icount 3559787886. 95-98 % of the interpreted
  instructions are in blocks still counting towards the compile threshold.
- Host profile of one 1500 s run [10-90] (--cpu-prof, 5 ms): kwemu interpreter/decode 49 %,
  JIT blocks 22 %, kernel wasm 21 % (flat: nothing above 0.5 %), host JS 4 %.
  decode + validate + lookupSlow = 11 %; 20.4 M block decodes and 988 nursery resets in 700 s.
- launchd honours `disabled.plist`: in 2 boots (182 s; 2 min) the 7 listed jobs that the controls'
  console logs name (airportd, thermalmonitord, apsd, cloudd, bluetoothd, mds, findmydeviced)
  never appeared, and cloudd/apsd did not crash-loop (without: 16+16 crashes in 25 min; 14+4 in 20 min).
Single observations, NOT established:
- Boot to the console prompt 86.5 s, 8.9 G instructions, 82.9 s host CPU [11]; ~400 s and
  9-10 min in the first two runs [52-90]. Different kernels/instrumentation, so "contention explains it" is
  likely but not shown. No run reached `loginwindow` under my probe: the one control that
  looked for it (A1) timed out at 1200 s [9 -> 54]; no boot-to-loginwindow budget exists.
- The launchd overrides made the one comparable boot SLOWER: 182 s, 12.7 G instructions,
  197 s host CPU [7-11] against 86.5 s/8.9 G/82.9 s [11]. The images differed (the second
  had an extra single-user prep boot, killed without unmount). The interleaved A/B meant to
  settle it was stopped after A1 (no loginwindow) and 2 min of B1. Hence XNU_VM_PROFILE=1 is
  opt-in and off; its gui/501 list is untested.
- JIT threshold 16384 instead of 131072, one single-user bench run: host CPU 82 s [12] against
  49 and 54 s [9-32] (two baseline runs, same work); interpreted share 8.1 % against 12.5 %
  (first written as 54 against 52-53). The same baseline later took 28 s [6]: host CPU time also
  swings 2x with the load, so this comparison says nothing about speed.
Refuted guesses of mine (do not repeat): "the 1024-slot JIT pool thrashes" - 0 evictions, 409
modules live at the end of the 700 s run (3238 compiled, 2829 freed, 1549 of them grown
regions); so `npool` is not the limit. "Host process at ~50 % = the guest idles" - no, the
Mac was oversubscribed. Not shown either way: whether bigger op arenas/block tables help
(work/perf/uk3-larger-caches.diff: compiles, needs KW_CPU_SIZE 72 MiB in wasm_user.c too, never run).
Not done: boot-to-loginwindow budget, the A/B, a kwemu or kernel optimisation, SMP and
snapshot notes. To redo: `tools/xnu-perf/vm-profile.sh`, work/perf/{ab,mu,bench}.sh (local;
ab.sh's images are deleted), on a quiet machine and the new base.

## Kernel fork: no build-machine paths in kernel builds; corrections (2026-11-29, ~21:00-21:30)
- Built kernels held the home path 247 times, all from __FILE__ (236 work/xnu, 11 work/hfs; kwemu none).
  tools/prefix_map.py gives -ffile-prefix-map flags (xnu/, xnugen/, hfs/, libpthread/, libdispatch/,
  IOHIDFamily/, hidgen/, kwemu/, the repo's own files as port/..., tools/...; $HOME -> build/ as the net) to
  every compile route: tri3.py (tree, port and kext objects), boot-iter.sh's port/raw, stub_link.sh's stubs.
- Measured on a full private build (979 tree + 287 port files, 121.6 base 54a579a, work/bi-prefix/A):
  tools/check_build_paths.py finds 0 hits in xnu.wasm, xnu-noasync.wasm, kwemu.wasm, kwemu64.wasm (home,
  account and host names, any case); the assert names are now 236 xnu/... and 11 hfs/...; kern.version has no
  build user; custom sections are name, producers ("Homebrew clang 18.1.8") and target_features. Of 2475
  objects one had hits, newvers' version.c, which is not linked; xnu-triage-all.sh no longer compiles it.
- A flag change now rebuilds: tri3.py --incremental keeps a hash of each object's command (OBJ.cmd) and an
  object without a matching one is stale (checked on build A: same flags 978/979 tree and 287/287 port up to
  date, one -D more: 0 and 0). boot-iter.sh uses that for the port objects only: each build directory
  recompiles all of them once. The tree objects (work/triage) are taken as they are: until
  scripts/xnu-triage-all.sh (or tri3.py --incremental over objsrc.txt) runs again, kernels keep leaking.
- select_objs.py sorts generated and port objects without the checkout's path (same order as before here).
- Not measured yet (builds and boots on hold): a second build from another directory compared with A,
  single-user shell-basics, tests/guests, the JIT's modules, the 32-bit kernel (lower32.sh).
Corrections to my earlier entries, after rereading the logs:
- "wasm_cs_signed=1 no longer corrupts launchd (19-min run)" is not supported. That run's log covers 9
  minutes (18:32:58-18:42:10), the last launchd line is at 18:35:29, and it then sat in the overcommit
  livelock: 2.5 minutes of activity without the trap.
- The launchd fix was not isolated. My runs without it varied only the EL0 timebase and the sysregs (none
  without the swap directory or with CS_SIGNED), and the first run with it also had the deferred-reclaim change
  (0039) in the tree. What was isolated is the single-user case: dyld's dynamic config page lost after
  memprobe 1000 before the change, not after.
- "memprobe 1100 MiB three times" was two runs (three verification passes), with at most 19 MiB of swap
  seen in use; that run's final curl line has no result. The memory-pressure case has never swapped (0
  swapouts), and 65 -> 21 s was one run each under different machine load.
- "A pool past 4 GiB of KVA panics" is one boot with a 2 GiB pool; that 4 GiB is the reason is a guess. That
  swapped-out segments count against the pool is from reading the code.
- VirtualMac2,1's target type, board and chip ids and product name are from memory, not from a guest.

## Kernel fork: the vm_page_insert boot panic, from source and existing logs (2026-11-29, ~21:20; nothing built or booted)
- My "a pool past 4 GiB of KVA panics" is wrong (wasm_init.c's comment still says it). xnu-12377.1.9's
  kmem_init_meta_front() populates the first and the last page of each pointer range's metadata; when that is one
  page the second insert asserts (kmem_metadata_init in the backtrace). 24 bytes per 256 KiB: one page up to a
  170 MiB range. The 8 GiB layout gives 288 MiB - (RAM + pool - 2 GiB) / 8: logged 352 (1024 RAM/512 pool), 288
  (1024/1024), 222-223 (2048/512) booted; 160 (1024/2048) panicked; 2048/1024 gives 160 too.
- 0046's guard (populate once) was compiled only where vm_kern.c is rebuilt: port/kva4-rebuild.txt, not
  port/rebuild.txt, so an 8 GiB 1.9 kernel took the tree object without it. 4 GiB kernels with one-page
  metadata (39, 72, 112 MiB ranges) booted.
- 121.6 has no such metadata. Logs at 2048/1024: 8 boots, none with this panic; seven after 54a579a (kmem_io
  128 MiB) without any panic(caller), three of them multi-user/WindowServer logs; one before it panicked "no
  memory for the fiber" (data ranges 74 MiB).
- What the 1 GiB pool costs 2 GiB guests on 121.6: pointer/data ranges 165/330 MiB (238/476 computed at a 512 MiB
  pool). A fiber takes 144 KiB (9 pages) of the private data range: at most ~2350 threads before guards and
  other users of the range (~3390 at 512 MiB). 3 GiB of RAM would leave ~19/37 MiB; run.mjs allows 5120.

## HID fork: entitlement objects are real (2026-11-29, ~21:00-21:35)
wasm_amfi.c's copy-object and string queries read the process's own signature
(XML blob, hash-checked by csblob_get_entitlements; OSUnserializeXML); absent
stays absent; wasm_entitlements_objects=0 = the old always-fail. Booleans are
still granted to all. Test: tools/xnu-ent/guest-test.sh KERNEL OUTDIR [BOOTARGS]
(sysctl kern.wasm_entitlement, only with wasm_entitlements_trace=1).
- xnu-12377.121.6, work/bi-hident, single-user, two runs each: IOServiceOpen('esuc')
  0x0 with the fix, 0xe00002c2 without; an unentitled copy is refused in all four.
  Every answer for WindowServer, opendirectoryd, securityd, loginwindow, configd,
  hidutil and ls equals codesign's on this Mac; six damaged signatures give absent.
- Those runs had "the kernel's OSUnserializeXML rejects <false/>" (91e4a14 says so
  too): wrong blame, the parser is fine. kwemu's stack overwrote the literal "false";
  see the next section.
- One multi-user boot (clone of isa-base.img): WindowServer runs = 1, never exited, after ~10 min;
  9 frames, the last all black (not the colour bars, no content). No
  without-the-fix GUI control on that image; input never tried.

## Switched to xnu-12377.121.6 (55b328e, 2026-11-29 ~21:36)
- CORRECTION to 55b328e's message: "two boots without it on 0105" should read
  "boots with 0105 do not show that panic" (gui-switch2, new1, gui1).
- The shared objects were rebuilt after it (JOBS=4 xnu-triage-all, 99 s, load 8-12):
  977 of 978 compile (vm_map_user.c: mach_msg undeclared, as before). It does
  not rewrite work/triage/objects/obj/libkern__...__xnugen__src__version.c.o
  (20:32): that object still holds the home path; it is not in the link list.
  The .o.d dependency files hold paths too (local build data).
- work/bi-121f (new directory; the HID fork's uncommitted boot-iter.sh hunk
  was used): check_build_paths on xnu.wasm, xnu-noasync.wasm, kwemu.wasm: 0 of
  3 with hits. tests/guests 5/5; tests/macos shell-basics, tools, net-basics
  pass; memory-pressure's lines (run by hand on a kept clone, not through
  run.py): 0 bad words, "after-pressure exec ok", 16.4 s, 1 GiB pool. Not run
  on it: WindowServer, the 32-bit build, the browser. work/bi is still the
  20:43 build.
- WindowServer without the HID entitlement fix (91e4a14): exit 1 in a loop on
  both bases, one finished run each (launchctl runs: new base 51, 92;
  12377.1.9 38, 60). "Cannot open the HID and display/cursor system." was not
  in either log.
- apsd's abort on the new base (signal 6, an ObjC exception from
  -[__NSDictionaryM setObject:forKey:]) is not od/run4.log's crash (signal 11
  in objc_release); whether it is new is open.

## Kernel fork: the kwemu stack overlap qualifies 8b6a377 and 7327684; thread limit (2026-11-29, ~21:30-21:55)
- kwemu's stack (boot-iter.sh --stack-first) starts at 0x40000 of the kernel's memory and grows down over the
  kernel's data, which starts at 0x4000 (read from the modules of build A, its 4 GiB build and bi-crash). Data
  has been at 0x4000 since fd6d154 (Nov 29 13:26), kwemu's stack first since dcaaa57 (Nov 28 17:29).
- **8b6a377's and 7327684's conclusions are qualified by it.** The kernels I compared before and after both had
  the overlap, and a rebuild moves which constants lie under that stack, so the comparisons have that confound.
  "launchd's heap corruption was a pmap bug" is unproven; so is the single-user dyld dynamic-config result as
  proof of it, and that the overcommit hang is the pool's size. The code facts stand (kernel-written pages
  had no modified bit; the segment limit was reached). Retest on fixed kernels is queued.
- Not touched by the overlap: the path-hit counts and object comparisons (bytes), and the ten kmem boots (no
  "user mode on kwemu" line in their logs). Provisional until rerun: guests 5/5 and shell-basics on build A,
  32-bit shell-basics, the JIT module dumps (128 and 126 modules, 0 path hits), the thread counts below.
- kmem boots, 12377.1.9 (bi-crash), 2 GiB of RAM, two each: pools of 32768 and 56320 pages pass VM bootstrap (223
  and 177 MiB pointer ranges, 32 K metadata); 61440 and 65536 panic in kmem_init_meta_front (167 and 159 MiB,
  16 K). Build A (121.6) at 2048/1024 passes, twice. Single-page metadata is supported, not proven.
- Second directory: 975 of 976 common tree objects and all 287 port objects byte-identical (the other is newvers'
  unlinked version.c), same link order; no linked kernel, two object names (they embed the absolute path)
  exceeded 255 bytes in that long directory. tri3.py's OBJ.cmd (e0c01df) makes names 4 bytes longer.
- Thread limit on 121.6 at 2 GiB, single-user probe: "no memory for the fiber" panic after 820-839 threads at
  the 1 GiB pool (twice), 1260-1279 at 512 MiB (once); difference 440 +- 20. A fiber is 128 KiB + a header = 144
  KiB, in a 256 KiB guard-object slot, 6 of 8 slots of 2 MiB usable: 990 and 1428 (438 apart) for data ranges of 330
  and 476 MiB. kern.num_threads is 2560. Thread counts of GUI boots are not in any log.

## kwemu's stack lay over the kernel's read-only data (2026-11-29, ~21:35-21:55)
boot-iter.sh linked kwemu with --stack-first (since dcaaa57): its 256 KiB stack was
at 0..0x40000 of the shared memory whatever --global-base said, and the kernel's
.rodata starts at 0x4000. User code running overwrote the constants just below
0x40000; wasm has no read-only memory, so nothing faulted. On one kernel "false"
(0x3fb23) was hit: OSUnserializeXML rejected <false/>, and a program with one false
entitlement had none. Which constants lie there changes with every link.
Every kwemu looked at had the stack at 262144 (both bases, kwemu32 too); the damage
itself was measured on two 121.6 kernels, single-user only (2 KB; a deeper stack reaches lower).
Found by: snapshot of a booted kernel vs the module's data segment.
- Fix: no --stack-first (the stack follows kwemu's data, in xnu_wasm_emu_area).
  tools/xnu-link/kwemu_layout.py fails the build (boot-iter.sh, lower32.sh) when
  kwemu's data or stack leaves the area, or the kernel's data, boot stack and emu area overlap.
- Regression: node tests/memory/rodata.test.mjs BUILD_DIR (boots, compares .rodata
  with the linked image). It fails with a --stack-first kwemu and passes with the fix.
- work/bi-hidfix (121.6, full build): rodata PASS; entitlements 0 of 254 different from
  this Mac (20 before); guests 5/5; shell-basics.
Any earlier result of a kernel built before this ran with damaged constants; not shown that any one of them was caused by it.

## Signing A/B: four multi-user boots, and what they can show (GUI fork, 2026-11-29 20:31-21:52)
Setup: work/isa-base.img (macos-full-gpu.img + static trust cache + /System/Volumes/VM,
owners fixed and read back: hfs-rootown.mjs --from 501:20), a fresh clone per run,
interleaved wasm_cs_signed = -1 (on), 0 (off), -1, 0; 2 GiB; lavapipe path; kernel
built 18:50 (12377.1.9 base, no HID, no machine profile), host files at 9d37d12.
**The kernel is damaged:** kwemu_layout.py reports kwemu's stack 0..0x40000, over the kernel's
rodata, so every result below is about that kernel only. The host is newer than the
kernel (it has HID's host side), the same in both arms.

| run | cs | ended by | loginwindow | WindowServer | SecurityAgent | opendirectoryd | last frame |
|---|---|---|---|---|---|---|---|
| 1 | on  | script end, 1241 s | yes | runs 2, exit 0, up | at the last check | 3 crashes | black |
| 2 | off | timeout, 1500 s    | yes | 2 aborts "Metal failed to build render pipeline" | not seen | 0 | 1 frame |
| 3 | on  | script end, 1145 s | yes | runs 2, exit 0, up | yes, 10.0 s CPU | 1 crash | Apple logo + progress bar |
| 4 | off | script end, 928 s  | yes | runs 2, exit 0, up | yes, 11.5 s CPU | 0 | black + arrow cursor |
(launchd never died in any run. "runs 2, exit 0": WindowServer's first instance exits with 0
and is relaunched in three of four runs, both arms; why is not known.)

Can show:
- loginwindow ran in all four, both arms. Its absence in boots g2-g5 is therefore
  not caused by the trust cache or by its absence. Which of the uncontrolled factors
  (image reused across kills, host plist edits left owned by 501:20, OS_ACTIVITY_DT_MODE)
  did it is not isolated: the boots that lost loginwindow also lost launchd's log.
- The "Metal failed to build render pipeline" abort happened with signing off, so
  signing does not cause it. Once in four runs; no plugin error precedes it. The 18:51
  WSSystemCanCompositeWithMetal abort is another failure, seen once, unexplained.
Cannot show:
- Whether SecurityAgent's "Unapproved caller" dialog is gone. Only the last frame of a
  run is kept (run.mjs XNU_FB overwrites); the dialog was not in the last frame of any
  run that drew, in either arm, and SecurityAgent may not have drawn yet (run 1: 1.3 s CPU).
  The dialog was seen once, on 2026-11-29 18:31 (status 0x1).
- Whether signing affects login. A pattern worth a test, not a result: opendirectoryd
  crashed in both signing-on runs (1, 3; signal 11 in os_unfair_lock_lock(NULL) at address
  0, the symptom tools/guest/od-nullsafe-lock.c describes as following a SUCCESSFUL password
  check; its callers inside PlistFile.bundle are unsymbolized here) and in neither off run
  (2 has no live WindowServer; 4 does). Run 1 also had two opendirectoryd aborts at 20:33,
  before the first frame, from `err`: not explained. If it holds on the fixed kernel, the
  login got as far as a successful check; the interposer (in work/isa-login.img) then matters.
- Stability of CS_SIGNED for every process: two runs of ~20 min. The "19 minutes" I cited
  is retracted by its author, and 9d37d12 says launchd's earlier corruption "was" fixed in
  wasm_pmap.c: not established (comment in wasm_amfi.c corrected).
- Any effect of load: the runs had load averages of 116 down to 3.
Sequence in runs 1, 3 and 4 (launchd's console log): loginwindow is spawned, creates domain
loginwindow/PID, starts UserEventAgent-LoginWindow and imklaunchagent; authd is spawned
(ipc) 25 s (run 4), 128 s (run 1) and 130 s (run 3) after loginwindow; then SecurityAgent
is in ps. (The guest's console log has no Dock or Finder spawn and ps never lists them.)
The last launchd console lines (20:37, 21:22, 21:43) are
unrelated daemons: the console log stops, so what loginwindow waits for after SecurityAgent
is not in these logs.
- Login chain, from loginwindow's own strings and the runs (no boots): autologin is asked of
  com.apple.logind ("LoginDServer autologinPW", plist RunAtLoad); logind is on the image and
  was spawned (pid 92) in runs 1, 3 and 4. loginwindow's steps before that are "do_autologin_check"
  and "invokeAuthPlugin_NORMAL_LOGIN_WAITING_ON_AUTHENTICATION"; the class names also have
  "dismissSecurityAgentLoginProgressWindow" (SecurityAgent owns a login progress window: possibly
  the Apple logo + bar of run 3, not checked). Their os_log texts ("%s | ...") are what says where it
  stops: next boot on the fixed kernel should run `log stream --level debug` for loginwindow,
  logind, SecurityAgent, authd and opendirectoryd, and keep every frame (XNU_FB keeps only the last;
  a host loop that copies the file on change is enough). desktop-user.sh's chown job for /Users/xnu
  ran (org.xnu-wasm.home) in the runs' log; ls -ln /Users/xnu inside the guest has not been read.
- (2026-11-30) The first input boot on that kernel (scratchpad hid/in1) stopped after 2 minutes at
  "stub: mach_vm_deallocate", before any swap: its picture is the start-up colour bars. work/bi-hident
  had the same undefined symbol (162 undefined, 155 on 12377.1.9's bi-crash); its one GUI boot did not reach it.
  Next: tests/darwin/gui/input-boot.sh BUILD_DIR IMG OUTDIR (INPUT_HOST=private copy for the fiber hook).

## 55b328e introduced a trap stub; the kernel link now applies Apple's aliases (2026-11-30 ~01:10)
- CORRECTION to 55b328e: the switch left `mach_vm_deallocate` undefined, so its
  first kernel caller (IOMemoryDescriptorMapDealloc, IOSkywalkSupport) stopped
  the machine: the HID fork's multi-user boot (scratchpad/hid/in1/boot.log,
  same kernel) ended "stub: mach_vm_deallocate". Its link reported no error. I
  had hit the same stub while rebasing, aliased it for kexts only, and never
  compared the undefined lists. Nothing in 55b328e's test list reached it.
- Also: every result reported with 55b328e and before eaf2fe9 was made on a
  kwemu whose stack overlaid the kernel's read-only data from 0x4000.
- Cause: Apple links the kernel with -alias_list all-alias.exp (from
  config/*.exports "_name:_target"; 121.6: _mach_vm_deallocate:
  _mach_vm_deallocate_external). Our link did not. 12377.1.9 defined that
  name itself. mach_vm_remap (kern_stackshot, dtrace_ptss) and vm_allocate
  (vm_pageout) were trap stubs on 12377.1.9 too, for the same reason.
  vm_map_user.c (does not compile: mach_msg) is not involved.
- Fix: tools/xnu-link/kernel_aliases.py reads the lists config/Makefile uses
  for arm64 macOS; gen_stubs.py makes each alias the link needs a call to its
  target (4: those three and OSSerialize::binaryWithCapacity).
- Guard: tools/xnu-link/check_undefined.py fails the link when a linked object
  needs a symbol that is neither aliased, in port/undefined-baseline.txt (what
  12377.1.9 left undefined: 153 names, not reviewed) nor in
  port/undefined-allow.txt (name | reason; needs the owner's review). Checked: it fails on an
  added symbol, on a missing allow entry and without the aliases.
- The other symbols newly undefined by the switch, all referenced:
  ml_device_is_prod_fused (default 1), ml_satisfies_x86_64_requirements (now
  Apple's own osfmk/arm64/x86_64_compat.c through reuse.txt),
  stack_overflow_panic_test and xnu_vs_xnu_panic_test (DEVELOPMENT sysctl),
  TestDextRematch::Dispatch and ::MetaClass::Dispatch (iig test class),
  vm_swapout_thread_running (zero data read by wasm_vmwatch.c: its line
  always prints 0 for it).

## Login boot 1 on bi-site3 (1edbd24): ended by the guest's idle sleep, not by login (GUI fork, 2026-11-30 01:10-01:18)
One boot; clone of work/isa-login.img (kept unbooted); host files frozen at 1edbd24; 2 GiB;
lavapipe path; logs to /tmp/ls.log by `log stream --level debug` and every frame copied.
Before booting, checked: 91e4a14, eaf2fe9, 3977c66 in history; wasm_amfi.c at 1edbd24 has the
corrected comment, the HID fork's entitlement objects and the trust cache; the binary is
Darwin 25.6.0 with IOHIDFamily and VirtualMac2,1; kwemu_layout.py passes.
1. Boot and multi-user came up; opendirectoryd, logind, loginwindow, authd and WindowServer ran at
   both snapshots (01:12:59, 01:16:51). None crashed. Crashes were cloudd 15, apsd 13,
   mobileactivationd 3, AmbientDisplayAgent 2.
2. WindowServer's first frame: RGhA (52476841) at ~01:14; wasm_scanout.h converts it. Frames kept: 4
   (colour bars from boot, black, black + cursor, black). Nothing else was drawn. Not a sign that
   login stalled: it ran only about 5 min past first frame.
3. SecurityAgent had not started at 01:16:51 (it came at the later check in A/B runs 1, 3 and 4).
4. At 01:17-01:18 the guest went to sleep: iopmrd "Sleep Reason: Idle Sleep" twice, then
   ON_STATE->SLEEP_STATE, IOCPUSleepKernel, machine_processor_shutdown, and ml_arm_sleep, a trap
   here: the run ends "xnu_wasm_start() -> unreachable" after about 7.5 min. The script's log dumps
   and the dscl test never ran, so this boot says nothing about where login stops or about dscl.
   The same machine profile kept no boot alive for longer? Not measured: other forks' boots
   on this base have not been compared. The old-kernel A/B boots ran 928-1500 s without it.
5. opendirectoryd under the trust cache with the interposer: launchd's job has
   DYLD_INSERT_LIBRARIES; pid 71 lived (at least ~6 min, 19 s CPU) without a crash. That the
   dylib was loaded was not checked (no vmmap), and no password check was tried: not a test of
   the interposer, only no crash so far. In the A/B the two signing-on runs crashed it at an
   earlier/later point of the login; this run did not reach that.
6. /Users/xnu was 0:0 at 01:13 in the guest; org.xnu-wasm.home (chown) had spawned at
   01:11:17. Whether it finished is unknown (see 7).
7. Correction: launchd's console lines are a delayed backlog ("Flushed 30 logs [limit: 20]"; lines of
   01:11 printed at 01:18). My "the console log stops at 20:37/21:22/21:43" in the Signing
   A/B section means last line flushed by then, not that things stopped. The same may apply to
   "no loginwindow line in launchd's log" in g2-g5.
Next: keep the guest from sleeping in a login boot without a kernel change (`caffeinate -dims &` as the
first input line, or pmset -a sleep 0 in the image), then repeat. For the kernel: idle sleep of a
machine with nobody at it should return from ml_arm_sleep (or not be offered), not trap.

## Input reaches WindowServer's HID queue (2026-11-30, ~01:10-01:32)
work/bi-site3 (1edbd24, with 90ad2d3), clones of isa-base.img, one boot each:
- scratchpad hid/in2: no input measured. The guest went to Idle Sleep (powerd, no power source) and trapped in
  ml_arm_sleep (the port has no sleep). "Sleep Reason: Idle Sleep" is in the two boots where the HID client works
  (this, gui1) and in none of ten others; why is not shown. WindowServer had exited 0 after 76 s, before the sleep.
- scratchpad hid/in3: kept awake (caffeinate; pmset changed nothing), run.mjs and host/ from a private copy with
  the fiber hook. IOHIDEventServiceUserClient's creator is "pid 196, WindowServer"; its
  EnqueueEventCount went from absent (0) to 50, the number injected (41 pointer, 6 key, 2 button, 1 wheel).
  Not shown: that WindowServer acted on them. No cursor in the last frame, an Apple logo with a progress
  bar (drawn at 01:29:20, about when injection began; nothing was drawn after). The image is byte-identical to
  isa/ab3.png, a BGRA boot: the half-float conversion (90ad2d3) gives the same picture.
  WindowServer: runs = 2, last exit 0 (the first exited after 53 s, cause not found).
  `hidutil list` and the before/after frames did not run: input-boot.sh used $!, which interactive bash expands (fixed).
- [fibers] (one boot, lower bounds): 576 threads, 153 tasks, 148 processes at peak; 96,748 saved stacks,
  largest 18,084 bytes, least room left 112,988; c_segments 1911, free pages down to 2129; thread_max 2560.

## GPU fork, the night of 2026-11-30: half-float scanout, shaders against Metal, corrections
Source, tests and single-user probes; no GUI boot. work/gpu-night, kernel work/bi-site3.
- host/gpu.mjs present() shows RGhA (rgba16float) surfaces from the GPU, on the canvas and for Node's PNG,
  with wasm_scanout.h's rule byte for byte: all 65536 halves per channel, Node/Dawn (tests/gpu/present-format.test.mjs)
  and Chromium's canvas (tests/browser/present.spec.mjs); metalscanout ... half runs both ends in the guest.
  Values are taken as display values, above 1.0 clipped: whether CoreAnimation's are encoded or linear is NOT verified.
  Of several textures on one surface the one copied back last is shown (it was the one created last).
- tests/gpu/shaders.test.mjs: MSL drawn by the Mac's own Metal and by the host path, pixels compared (18 cases). Until
  now the gaps patch was only validated (naga): correct pixels were never checked. Found and fixed: MSL constexpr
  samplers (filter bits guessed, address modes ignored, and the word lost bits as a JSON number). Two known
  differences are in the test: a mip filter with clampToZero or pixel coordinates takes the nearest level, or
  level 0 when the level is implicit.
- "QuartzCore draws points" was wrong. All recorded requests (80) draw triangles or strips. The [[point_coord]] fix
  of e3623a7 never took effect (it compared a bit carrier with vec2<f32>), so every live use was refused. Now it
  gets a constant in variants that draw no points (Metal gives no defined value there; two shaders, two results).
  It is live in 2 of 17 fixed_frag_lph_cpf specializations. Point expansion is not needed for anything recorded;
  variants that do draw points are still refused. CoreImage: not started, not quick.
- All 80 recorded requests translate and their 160 modules compile in Dawn's Tint, but 19 ask for a framebuffer-fetch
  pass plan, which the executor refuses: those draws are dropped. All were recorded before the family change.
- Kernel constants: every guest result of mine up to 2026-11-29 20:05 ran on kernels built before eaf2fe9. Measured on
  the last of them, work/bi-gfx: tests/memory/rodata.test.mjs lists 6 changed ranges (0x3f7e0-0x3fff9); bi-site3 passes.
  No result is shown to have been caused by it; none shown not to have been. Not affected (no kernel): the
  coverage scan, replay.test, pretranslate keys. Rerun on bi-site3, all pass: metalprobe, metalbench, metalscanout
  (BGRA, half) in Node; the same in Chromium, memory64; boot.spec and fb.spec. input.spec fails as before this work
  (its key codes). Not rerun: every WindowServer boot (ws1-ws12), and their counts, crashes and frames.
- In Chromium the GPU does not open on the 32-bit-memory kernel, which the page picks by default here
  (IOServiceOpen 0xe00002c7): 64 MiB arena, default RAM: no; 16 MiB, default RAM: yes; 16 MiB, 2 GiB: no.
  ?w32=0 works. Not fixed; gpu.spec.mjs names ?w32=0.
- The default wasm (work/m2w/target-js) and the AirWgsl tree in work/m2w were not touched: rebuild from the gaps patch
  (gpu/metal2webgpu/README.md). With the old wasm host/gpu.mjs says once that constexpr samplers are guessed.
- Unproven about frames on the host path: no WindowServer frame was ever compared with lavapipe or a Mac, only looked
  at (cursor on black); "pixels identical" in metalbench is 3 sampled pixels; refused draws and dropped command
  buffers leave holes the stats do not count; no-op Metal methods (the catch-all) may drop work silently;
  generateMipmaps, stencil and unequal attachment sizes (ws10's WebGPU error) are not done; waitUntilCompleted returns at
  submission; frames with the Mac families; the colour of RGhA frames.

## The guest does not sleep; shutdown and restart end the run (2026-11-30 ~01:50)
- bi-site3's multi-user boots (the GUI lead's, mine) went to idle sleep after
  ~10 idle minutes and stopped in ml_arm_sleep ("unreachable"); it was deployed
  at 01:13 after single-user checks only.
- Cause: IOPMrootDomain takes /defaults sleep-disabled from the device tree as
  "no idle or demand sleep" (checkSystemSleepAllowed, test_sleep_in_vm undoes
  it; cpu.c: "Until sleep is supported on APPLEVIRTUALPLATFORM"). Ours lacked
  it. Now 1 (wasm_dt.c, XNU_WASM_SLEEP_DISABLED). A real VM's device tree was
  not read; the inference is from XNU's source.
- ml_arm_sleep is noreturn and cpu_sleep's caller NOTREACHED: no failed sleep
  to return. patches/xnu/0107: IOCPUSleepKernel logs and returns at once (its
  caller expects to come back awake); ml_arm_sleep, if reached, logs and stops
  the machine through the host.
- XNUWasmPlatform::haltRestart: the new host import xnu_host.halt ends the run as
  "guest shut down"/"guest restarted" (host/kernel.mjs GuestHalt, main.mjs's
  status line). An older host fails to link: "halt: function import requires a
  callable". Host and kernel deploy together.
- Tested: work/bi-site4a (HEAD 12c4c10 + these changes): single-user halt and
  reboot, shell-basics, tools, net-basics, net-apps, memory-pressure, 32-bit
  shell-basics at 1 and 2 GiB, rodata, guests, boot.spec and halt.spec in
  Chromium (32-bit and memory64). One idle multi-user boot (work/bi-site4a-mu
  .log): 18 guest minutes (01:28:56 to 01:47:10), no Sleep Reason, stub or
  panic line; the last idle-sleep assertion was released at 01:34:47;
  WindowServer runs = 2, last exit code 0 (one restart, cause not looked at).
  Not tested: multi-user shutdown (running), 32-bit multi-user, the page in
  multi-user, Firefox/WebKit, anything past 18 minutes.
- Other entry points of the class, from source: PE_cpu_halt has no caller here;
  processor_exit from a program is refused (KERN_NOT_SUPPORTED) unless the
  boot-arg processor_exit=1 (board_config.h: only a T6000 development build sets
  XNU_ENABLE_PROCESSOR_EXIT); "Halt/Restart Timed Out" fires only if a PM client
  blocks 30 s during shutdown. Not exercised.

## Which kernel the page picks (any-host fork, 2026-11-30 ~01:45-02:00)
Source and browser tests, Chromium, kernel work/bi-site3, HEAD d419b50 plus this change; no GUI boot, no image writes.
- web/compat.mjs plan()/pickDram(), web/worker.mjs: memory64 for ?gpu=1 and Full boot (2 GiB of RAM where the device
  reports >= 8 GiB), 32-bit for Shell, devices <= 2 GiB, no memory64. The Worker switches for a Full boot (plan's
  fallback.full), because the page's engine does not pass plan() the mode. ?gpu=1 on 32-bit says so.
- tests/browser/compat-plan.spec.mjs 10/10 (the rules; the page with an empty HFS+ disk: build and RAM really used).
  boot.spec 10/10 (default and ?w32=0); fb, present, ui pass.
- macos-cli.img read in place, the host-GPU bundle and probes typed into the page's RAM overlay: ?gpu=1 alone gives
  memory64 and 2048 MiB, the GPU opens, fill and clear are right; ?gpu=1&w32=1 prints the message and the probes
  find no Metal device.
- gpu.spec itself was NOT run (no staged image; clones were off limits). Its steps stop on the cli image at newLibraryWithSource:
  Apple's MTLCompiler aborts (report_fatal_error, reason not read) in all three probes. Same on the unchanged page
  with ?w32=0, so not this change. compute, metalbench and metalscanout are therefore unmeasured here.

## Stackshots are refused, not a trap (2026-11-30 ~02:05)
- CORRECTION to d04178f: multi-user shutdown did not work on its kernel
  (bi-site4a): a stackshot during shutdown trapped into the missing debugger
  (work/bi-site4a-sd.log, 0xdeff; by which process is not known).
- validation_disables=0x10 in the default boot args (KF_STACKSHOT_OVRD, XNU's
  own switch; compiled in because DEVELOPMENT is on): both stackshot entry
  points answer KERN_NOT_SUPPORTED. The same root stack_snapshot_with_config
  call traps on bi-site4a and returns errno 45 on bi-site5 (work/w121/ss-*.log).
  Tools that need stackshots (spindump, kernel hang reports) get that error.
- bi-site5 (kernel of this commit; wasm_init.c's comment was edited after the
  build, same line count): multi-user shutdown -h now ends "guest shut down"
  in one run (work/bi-site5-sd.log; another fork's boot overlapped its first
  minute), single-user halt, shell-basics, memory-pressure. The other lists
  were run on bi-site4a, not on bi-site5.
- What can enter the missing debugger (source, not exercised):
  any kernel panic (DBOP_PANIC), inherent. Stackshots: gated. Root only:
  sysctl debug.panic_test and the spinlock/simultaneous panic tests;
  grab_pgo_data(PGO_RESET_ALL) (DBOP_RESET_PGO_COUNTERS, -DPGO is defined);
  host_reboot(HOST_REBOOT_DEBUGGER) with the host privileged port. An invalid
  mach trap only if kern_invalid_debug is set (it is 0). PE_enter_debugger only
  with DB_NMI in debug= (0x8 is not it). Typing the 32-character "automatic
  NMI" string on the serial console. dtrace's dtrace_debugger glue: not followed.

## Login boot 2 on bi-site3: credentials work, login waits at the install-phase screen (GUI fork, 2026-11-30 01:32-02:08)
One boot; same kernel and host as boot 1 (1edbd24; md5 caee486c xnu / 1c1e3098 kwemu), `caffeinate -dims`
first; 2 GiB; clone of isa-login.img (unbooted); two other boots were running (load ~10);
host run 35.6 min (2135 s of input), disk 9 GiB at the start, 7 at the end. No sleep.
Verified:
- caffeinate holds: pmset shows PreventSystemSleep 1 (pid 201). Idle sleep did not recur in 35 min
  (one run; boot 1 slept at ~7.5 min).
- **The opendirectoryd interposer loads under the trust cache:** lsof shows od-nullsafe-lock.dylib as
  text of pid 71 (runs = 1). It is ad-hoc signed, not in the cache.
- **`dscl . -authonly xnu xnu` = 0** and opendirectoryd was the same pid 71 afterwards, no crash line
  for it in the run. (Without the interposer, the A/B's two signing-on runs and the rebase fork's boot
  crashed at a NULL os_unfair_lock: consistent with, not proof of, that difference.)
- The screen: Apple logo + bar at 13 % (01:41:17), then 38 % (01:41:38, 01:41:30-38 the same as later);
  no frame after 01:41:38 changed in 26 min (7 distinct frames; 13 reached run.mjs, which counts
  repeats too). The rebase fork's live frame and the A/B run 3 had 38 % too (0.376-0.389).
- The bar is the Installer Progress app's, at loginwindow's request: loginwindow's strings have
  startLoginProgressWithBootInstall:addFLOProgress:, prepareForSession - needsBootInstall: %d,
  performBootInstallWithCompletionBlock:; `Installer Progress` (pid 63) was running from the start.
  NVRAM IASInstallPhaseList/IASCurrentInstallPhase were written at 352 s (10-byte phase) and
  572 s (16-byte phase); the rebase fork's boot shows the same two writes at 610 s. Phase names are
  not in the log.
- At 38 % loginwindow (pid 108) used no CPU for the rest of the run: 2.79 s at 01:43:46 and at
  02:07:49; Installer Progress 8.51 -> 8.57, WindowServer 2:24 -> 2:49. No SecurityAgent, no
  Dock, no Finder by 02:07:49. coreauthd started between 01:34 and 01:43.
Not known, and not found by this boot:
- What loginwindow is waiting for at 38 %. It is idle, so a stack would show it.
- Whether needsBootInstall is the cause. The image has no boot-install marker that I looked for
  (/private/var/install/boot-install.plist, .AppleUpgrade, /Library/Updates, softwareupdate: none;
  .AppleSetupDone is present; /usr/libexec/bootinstalld is on the image), and I have not seen
  loginwindow's own decision line.
- The captured log was empty for loginwindow's lines: the KEY grep (needsBootInstall, prepareForSession,
  Boot Install, autologin) printed nothing. Whether log stream missed them (levels, private data, started
  after loginwindow) is not known, and /tmp/ls.log was lost with the clone (my run script deletes it);
  the per-snapshot dumps also failed after the first (unquoted wc padding broke `tail`).
- /Users/xnu was still 0:0 at 01:34.
Next boot: sample loginwindow's stacks (sysctl kern.wasm_ustack=$(pgrep loginwindow), -disable_aslr) once it has
been idle at 38 % for a few minutes, and read /tmp/ls.log out with base64 before the image goes away.

## What loginwindow waits for at the install-phase screen: the blocking chain, from stacks (GUI fork, 2026-11-30 ~02:20)
Source: the HID fork's logo boot on bi-site3 (its boot.log, stacks by kern.wasm_ustack, -disable_aslr, two samples
02:09-02:12 and 02:13-02:17 guest time); no boot of mine. Addresses of loginwindow, authd and the shared cache
are symbolized against this Mac's binaries (the image copies them from this Mac, same 26.6.2 build).
1. **loginwindow (pid 109)**: a thread is in -[LoginApp invokeAuthPlugin_NORMAL_LOGIN_WAITING_ON_AUTHENTICATION] ->
   -[LoginAuthRefMgr login] -> AuthorizationCopyRights -> xpc_connection_send_message_with_reply_sync (mach_msg2).
   It waits for **authd's reply** (Security.framework to com.apple.authd). The main thread idles in the run loop.
   Both samples identical. This is the "waiting on authentication" stage, after its log "Login Window Started Security
   Agent". The install-phase bar's phase names are read: IASCurrentInstallPhase = "loginwindow Boot" (16 bytes),
   the first was 10 bytes ("IOKit boot" in the log text of startLoginProgress). needsBootInstall is
   [[installationManager queuedPackages] count] != 0 (disassembly); no boot install was seen.
2. **authd (pid 170)**: the thread serving the request is in its mechanism runner (function at 0x10001300c: strings
   builtin:authenticate, "Agent Event Queue", "Agent Action Queue", com.apple.security.agent(.login),
   com.apple.security.authhost, "engine: running mechanism") in dispatch_semaphore_wait (0x100013d5c): it
   waits for the **agent's mechanism result**. Both samples identical. (Function names are inferred from strings;
   authd has no symbols.)
3. **SecurityAgent (pid 581)** is that agent: 22 threads, 21 identical in both samples. Main thread 0xa36 is in a
   Core Animation commit (CA::Transaction::flush_as_runloop_observer -> prepare_image -> copy_image) waiting in
   RenderBox (RB::ImageProvider::wait_phase, pthread_cond_wait, under copy_iosurface). One other thread, 0xfb2, is
   running in a library outside the shared cache (unidentified: 0x115..., called from 0x1165... and 0x1141...,
   presumably the CPU Metal path; the rest of that thread's chain is the same in both samples). ps: 2:41 CPU at
   the first reading, 8:47 at the second: about 6 min of CPU in a bit over 9 min. So the login window's UI is being
   rendered, slowly: a guess at "slow, not stuck". Not shown: whether it ends, or what it compiles or draws.
   opendirectoryd crashed on that image (no interposer) with the known SEGV signature and was respawned (pid 612).
4. Not blocking (from the same stacks): logind (run loop), coreauthd (run loop), Installer Progress (condition waits,
   run loop), WindowServer (run loops, one request wait in CGXRunOneServicesPass).
The answer to "what is loginwindow blocked on, and where is it": the reply of authd (Mach/XPC service com.apple.authd)
to AuthorizationCopyRights. authd in turn waits for SecurityAgent, which is waiting for its own UI rendering.
Boot 2 of mine (interposer, no SecurityAgent by 02:07): whether the same chain, I have no stacks to say.
Login2's missing loginwindow log lines, as far as I can tell: the predicate (process IN {"WindowServer","loginwindow",...})
matches on this Mac (27 lines in 6 s); loginwindow's 3569 os_log checks are 3518 at default level, so
--level debug includes them. My `log stream` started at the first shell prompt, after loginwindow's
prepareForSession; that explains the early lines, not the later ones. Whether the guest's logd drops them is not
shown (my file was lost; the HID fork's counts at the end of its boot will say).
Next (cheap): one ustack sample of SecurityAgent on another kernel/host path (the host GPU route) to see whether its
rendering finishes; and the interposer in the HID image to see whether opendirectoryd's crash changes the sequence.

## The host-GPU login boot, why it was black, and what lavapipe compiles cost (browser/GPU fork, 2026-11-30 02:00-07:10)
**Boot** (work/gpu-night/boot: bi-site5, clone of isa-login.img with the host backend, 02:25:52 to 02:49:30, stopped by
its 4 GB floor; load 13-16). Processes that opened the host GPU: WindowServer (109) and Installer Progress (63).
SecurityAgent did not. Totals at the end: WindowServer 194 batches, 1770 commands, 166 draws, 2 dropped (pass plan
PerPrimitive: framebuffer fetch), 0 WebGPU errors, 0 refusals; Installer Progress 1 batch, 0 draws. 82 presents in
all; the batch and draw counts do not change after 02:30:52. Kept
frames: one at 02:25:53 (before WindowServer; no black pixel in it) and a black one at 02:27:16; fb.png is all black.
- SecurityAgent (418) did not crash: spawned 02:29:42, launchd: "exited due to exit(0), ran for 42504ms" at 02:30:25,
  1 s after authorizationhost (430) exited 0; no second one. 1.44 s of CPU. That it ended because authorization
  succeeded is my reading, not shown. Not comparable with the lavapipe boot's SecurityAgent: this one opened no GPU.
- After it loginwindow's main thread is in SecKeychainLogin -> StorageManager::login -> DbCreate -> a Mach reply
  (four samples, 02:34 to 02:49, the same; securityd by the API, its own stack was not sampled). Another loginwindow thread
  waits in asl_log -> _xpc_pipe_routine for a reply in all four (syslogd, pid 64, was running; not sampled). No Dock
  or Finder. WindowServer idle in its run loops.
- HID fork's lavapipe boot, third sample (02:21:35): SecurityAgent out of RB::ImageProvider::wait_phase, main thread
  in CMPhoto under ImageIO's HEIF reader (CPU 10:16): its shader compile was slow, not stuck.
**Why black** (found after the boot; both fixed in host/gpu.mjs, shown by host-side tests, not yet by a boot):
1. bindGroups() bound a texture without uploading its guest memory; only render targets and blits did. WindowServer's
   textures at 02:33 (inspector): 84x103 RG8Unorm and three 234x18 BGRA8Unorm over guest memory (the sizes of the
   Apple logo's mask and the progress bar; that they are these is inferred), so every sample of them was 0.
   tests/gpu/shaders.test.mjs: 5 tests failed before, pass after (a shader's writes to such textures were lost too).
2. The 2 dropped draws: QuartzCore's generic fragment function reads [[color(0)]] although the device reports no Apple
   family, so "the Mac families avoid framebuffer fetch" (docs) was wrong. Now drawn one primitive per pass from a
   snapshot. 24 of the 86 cached translations of WindowServer runs are of this kind; all 86 are valid WGSL on Dawn.
Which of the two blacked out which pixels is not known.
**Asynchronous pipelines**: newRenderPipelineStateWithDescriptor:completionHandler: (and the options and compute forms)
never called back, on both backends (Metal's base class asks [self compiler], nil). Added in m2w_guest.c
(tests/darwin/probes/asyncprobe.m: all ok in the guest). The lavapipe plugin still has it; the lavapipe
SecurityAgent got past RenderBox without, so it was not what held that one.
**Per-process reports**: dropped draws, WebGPU errors, unimplemented selectors by process (M2W_NOTE, error scopes);
XNU_FB_KEEP=DIR keeps each distinct frame; the report also on SIGTERM.
**lavapipe's compile cost** (single-user, bi-site5, tests/darwin/probes/fsbench.m: pipeline + first draw of 6 UI-like
shaders; one boot each group, load ~4-12, +-15 %):
| | total ms |
|---|---|
| cold, no disk cache | 13549 |
| cold, GALLIVM_PERF=nopt | 5810 |
| cold, filling the disk cache | 10498-11812 |
| warm disk cache | 642-751 |
| nopt, warm | 550 |
| host GPU, cold / next process | 2022 / 7 |
The slowest single first draw cold: 3.5 s (a fragment function that switches over 6 paints). Cache: 2.2 MB, 23 files.
Plus, each process: device 2.7-6.8 s and library 1.7-3.2 s on lavapipe (no cache for these). nopt and default do not
share entries. **A prefilled cache works**: copied aside and back 677-956 ms, from another directory 1236 ms (no m2v cache there),
owned by uid 501 907 ms, after touching every driver dylib 855 ms, after a reboot 642 ms. Not when the user cannot write the
directory (root-owned, readable: 10087 ms), so each user needs a copy. Not tried: filling it on the Mac
instead of in the guest (LLVM's CPU name is likely to differ).

## Login boot 2 on the host GPU: the logo, what the keychain step waits for, the user's session starts (browser/GPU fork, 2026-11-30 07:03-07:50)
work/gpu-night/boot2: bi-site5 (older than 8ee4a3f), host JS at 69ee719/7ee2a20, clone of isa-login.img (interposer),
-disable_aslr, 2 GiB, off: apsd, mobileactivationd, cryptexd (disabled.plist), cloudd from 07:14 (its 13 crashes by then).
Two other VMs, load 5-8. 07:03:54 to 07:38:00. Frames, stacks, logs in boot2/ and boot2/out.
**Frames**: the Apple logo and the progress bar from the host GPU, first at 07:11:02, 14 frames to 07:11:30. WindowServer 193 draws,
0 dropped, 0 WebGPU errors. Black before, shown now with 69ee719; which of its two fixes did what is not separated.
**Keychain step** (two samples 60 s apart, 07:19:16 and 07:20:17, the same; also at 07:22 and 07:24 no change was seen in ps):
loginwindow main: SecKeychainLogin -> DbCreate -> Mach reply from securityd. securityd's main thread:
applekeystored_xpc_client_kb_load -> xpc_connection_send_message_with_reply_sync, i.e. a reply of com.apple.applekeystored.
launchd: that service launched 07:11:31 ("ipc (mach)"), exit 0 after 644 ms, again every 10 s, 81 runs by 07:25. It is make-disk's
stand-in (a copy of /usr/bin/true): it never receives the message, so the sender waits forever.
**Test in the same boot** (the queued input lines changed through the inspector): launchctl bootout system/com.apple.applekeystored.
securityd in the same second (07:25:20.82): "applekeystored not available", "creating keychain
/Users/xnu/Library/Keychains/login.keychain-db"; the file 0 -> 20460 bytes, then secd ran for uid 501. So the chain is shown,
not inferred. That the earlier boot (02:30) waited for the same is inferred from the same loginwindow stack.
**The next wait**: loginwindow main in syslog()'s mutex (from AppleKeyStore's "not available" message), held by its thread 0x707
in asl_log -> _asl_mt_shim_send_message -> an XPC pipe: com.apple.analyticsd.messagetracer (the only such name in libsystem_asl's strings:
inferred). syslogd was idle. analyticsd exits 1 at every launch: "[Sandboxing] failed to resolve user's home directory: [2: No such
file or directory]"; the Mac's home of _analyticsd is /var/db/analyticsd (that the image lacks the directory was not looked at).
bootout of com.apple.analyticsd (07:29:20): loginwindow's main thread in its event loop by 07:30:12 and launchd starts
gui/501 (07:29:17: the two clocks are the guest's echo and launchd's) with about 40 agents by 07:34; no Dock or Finder spawn was seen in the log up to 07:31:25 (the console
is behind; the panic came before the rest).
**End**: panic 07:38:00 "no memory for the fiber of thread ... @wasm_cswitch.c:175" while a work queue created a thread; 8ee4a3f
(02:13, after bi-site5 was built at 01:54) is the fix that should answer it: not run here.
**A cost of framebuffer fetch**: WindowServer's 3:18 of CPU and a guest that stood still from 07:07:54 to 07:11:02: the host built
one pipeline (pipelineMs 185986). Its fragment WGSL is 4.4 MB. Offline on this Mac: 95 s when its content is new to Metal, 1.1 s the second time
(Metal's own cache), so a page's first login stops for minutes. c6b32dbb..., the pipeline of 69ee719's fetching draws.
**iconservicesagent** (uid 501) opened the GPU: 59 batches, 12 dispatches dropped, CoreImage's ci_stdlib and ci_filters refused
("HASH is not the SHA-256 of its module"; refused as files on the Mac too, so not guest corruption).
**Ownership**: /Users/xnu is 0:0 in isa-login.img itself (read with owners on, before any boot) and 501:20 at 07:13 and after
(/Users/xnu/Library, Keychains, the uid 501 folders under /private/var/folders too). What changed it: not seen.
/private/var/db/mds: 0:0, messages/se_SecurityMessages; messages/501 exists after the first bootout.
launchctl: securityd (75), securityd_system (120), syslogd (64), authd (160), opendirectoryd (71) all runs = 1, never exited; no
crash lines of theirs. Crashes: cloudd 15 (13 before it was off), NotificationCenter 18, routined 16, axassetsd 14,
ScreenTimeAgent 15: routined, axassetsd, NotificationCenter and AmbientDisplayAgent at the same pc, _libsecinit_appsandbox's cold path.
**cloudd**: its stream ends at "Welcome to cloudd, running on version <private>... running as user 0" with no sandbox line (log
stream also said messages were dropped); abort: bt 0x180405978 0x10000ab18 0x1801344e4. So its sandbox error string is still not known.

## 2026-11-30: the HEIC decoder's crash was our IOSurface (surface references, use counts, attachments)
SecurityAgent's login picture: VTDecoderXPCService died (signal 11, str s0,[x3] at VCPHEVC+0x90320, KERN_INVALID_ADDRESS at a page
start). Three bugs, each measured on macOS 26.6 (25G83) by raw calls on IOSurfaceRoot, now matched (tests/darwin/probes/surfref.c,
58 checks, 0 wrong on this Mac and in the guest, single-user):
1. References: a lookup by port of a surface the task holds must answer address -1 (the framework counts it itself), by id fail;
   the last release makes trap 4 (hide) and trap 5 (drop). Ours answered with the address and released on both traps: one of two
   references released unmapped the other's memory. Unfixed (bi-site5): decoder crashed in 3 of 3 headless decodes that reached it.
   Fixed: 0 crashes in 4.
2. Use counts: IOSurfaceIsInUse reads shared page +0x18/+0x1c (clients using, by category); never written, so always 0. With (1) only, the decoded
   picture had tiles three places early. Writing them fixed the positions. The seed also starts 0 and rises at the write lock.
3. Values and bulk attachments: 0x1b's id is at +0x98, readers use the shared page (+0x34, 22 masked fields; +0x6e the matrix);
   0x9's [value, key], 0xa, 0xb and 0x5 were ignored or refused. Lost: the BT.601 matrix, pixels converted as BT.709.
Decode of DefaultAerial.heic (3840x2160) on an isa-base clone without WindowServer/loginwindow, after all three: patch of 16x16 identical to libheif,
32x32 box averages max 1, mean 0.079 (Apple's native: max 2, mean 0.505; the two Mac decoders against each other 2, 0.553).
Not shown: the GUI boot; a decode with other formats; kwemu's NEON by lockstep (only that this picture is right). Not fixed: a surface whose last holder is a port stays in our table after the port goes
(on this Mac it goes; measured, same before and after); trap 8 accepted without effect; 0x1a (CopyDataValueBytes) now fails, it used to answer
other data. Also: 0xa's reply needs its descriptor prepared (the probe panicked the first version).

## kwemu: JIT threshold 2^18, TPIDRRO inline, dispatch study (perf fork, 2026-11-30 ~01:00-08:00)
Method: private tree work/kwemu-perf (= upstream + 0001-0006, checked by tree hash); kernels
from work/bi-hidfix (the fixed stack); single-user boots of work/macos-cli.img read-only
(its mtime is unchanged, 21:43:48, after all of them); ABBA; plain (not stats) kwemu; `time -l`
instructions and cycles next to CPU and wall time; load noted per run. Three workloads:
proc (25 commands x 6: process churn), mix (shell commands, plutil, find, tar), cpu
(perl/awk/md5/gzip). kwemu_layout.py (eaf2fe9) and a check of mine pass for every link.
Established on these workloads, base against 0007-0009 (6 runs a side, load 5.3-9.5, median, ranges
separate unless "~"):
- proc: wall 13.1 -> 12.0 s (-8 %), CPU -23 %, cycles -22 %, instructions -14 %.
- mix: CPU -23 %, cycles -17 %, instructions -6 %, wall ~ (-19 %, ranges overlap).
- cpu: ~ everywhere (CPU -3 %).
Where it comes from: the threshold, 2^17 -> 2^18 (alone, 4 runs a side: proc CPU -19 %, instructions
-13 %; mix cycles -9 %; wall ~). Fewer modules: 1549 -> 575 in proc. Each extra module
costs V8 about 40 M host instructions (helper threads included, 2^15 test). It does NOT raise JIT
coverage: interpreted share goes UP (proc 30 -> 36 %, mix 23 -> 30 %, cpu 1.0 -> 1.3 %, one
stats run each, the base ones on an older kernel). TPIDRRO (0008) alone: instructions -2 % on cpu (separate),
everything else ~.
Negative results: 2^15 (4 a side): CPU +57 % mix, +64 % proc; wall ~. 2^19 against 2^18: proc ~,
cpu/mix CPU -4..-5 % (4 a side), proc instructions +1.5 %; not taken. 16 KiB data-TLB
fill-ahead: ~ everywhere, dropped. Block-table hash with pc bits >= 29: conflicts unchanged
(1.40 -> 1.44 M evictions), dropped: they are capacity. JS crossings of kw_run: 0.5 % at most, so a wasm
trampoline was not built.
Why code is interpreted: nothing is refused (never/hb_static/tail_static ~ 0 in all single-user runs);
it is blocks counting down to the threshold (95-98 %), and 60 % of proc's block decodes are block-table
replacements. A larger table or arena needs KW_CPU_SIZE (kernel side) and upstream
measured that as no gain; not tried here.
Correctness, all equal to base: `zig build test` with the 20000-program fuzz 192/202 (7 skipped, the 3
failures 0003-0005 bring), wasm+JIT units 138/138 (SIMD and not), kwemu-harness native/--ref/--lockstep
on pactest, ldapr, dot, ldapur, tbi, fnbench and the Darwin hello. Mutations of TPIDRRO are caught.
Guest probe (262 classes, tools/xnu-isa, one clone of macos-cli.img, deleted): base, tls, tlb, and on
work/bi-site5 the exact final tree (0001-0009 from upstream, tree 314eda37...) and the base kwemu: 262/262,
no difference line. tests/browser/bench.spec.mjs (Chromium, chromium project = the page's default build;
that the 32-bit kernel was loaded I did not see from a request log), private server and build dirs, kernel
bi-site5-kva4, kwemu lowered with the same flags as lower32.sh: base against final, 6 runs a side after
discarding round 1 (another fork used my server), load 5.6-7.0: JIT on 35 ms against 35 ms, off 232 against
229: no difference, but the bench is a ~35 ms guest, so it could only show a regression.
The kernel my timings used (work/bi-hidfix) has since been deleted by its owner and my frozen copy by me:
those numbers cannot be repeated bit for bit. NOT covered: no multi-user or GUI run, other-machine run,
JIT-on memory32 workload of any size. Not applied to work/unkernel: the shared builds change when
someone applies 0007-0009 there (setup.sh picks them up).
Also found: upstream's stats-build generic-word table indexed past its end (9-bit hash, 256
entries: reads, could write, into the read TLB; stats builds only, 0007).

## Stand-ins that never answer, account homes, the desktop user's home (GUI fork, 2026-11-30 ~08:00; no GUI boot)
After 16bec9e (securityd waited for com.apple.applekeystored; analyticsd without a home directory).
1. **applekeystored**: Apple's binary is NOT put back. launchd's embedded boot task keystore-init runs
   /usr/libexec/applekeystored --init itself, and Apple's faults there: signal 11 in single-user on bi-hidsurf (rc 139),
   which is what stopped multi-user before (line "strcmp()s a NULL preboot mount point"). So the stand-in stays for the boot
   task and the JOB is off in launchd's override (vm_no_answer_labels: make-disk every profile, XNU_VM_PROFILE=0 none;
   vm-profile.sh; multiuser-prep.sh and multiuser-standins.sh through plutil). launches of the job in GUI logs: 154 (login boot 2), 81.
   **watchdogd**: the same kind of stand-in, holding com.apple.unblock and com.apple.watchdogd.optin.registration; launched
   once per boot in three GUI boots' logs, so nothing messaged it. Left as it is. Apple's watchdogd exits 0 in single-user
   (no IOWatchdog); under launchd not tried.
2. **Account homes**: of the 50 accounts launchd jobs name (UserName) on isa-login.img, 26 have a home on this Mac and not on the image,
   none has one there (analyticsd, locationd, securityagent, hidd, timed, biome, ctkd...). make-disk creates the home of
   every /etc/passwd account that this Mac has as a folder (45), empty, with this Mac's mode. Not covered: directories a
   job names otherwise (WorkingDirectory and the like); jobs of user "mobile" (no such account here).
3. **Owners**: make-disk cannot chown, and the import made everything root's. It now writes a list
   (/System/Library/xnu-wasm/xnu-wasm-owners) that host/hfs-rootown.mjs applies after its root pass, in the page's import
   and in the node tool (314k records: 0.5 s). It wins over a later --from run. tests/disk/owners.test.mjs: macOS reads the
   owners and enforces them, fsck_hfs is clean; fails without the change.
   **/Users/xnu**: 0:0 in the image because the import makes the host user's files (uid 501 too) root's; 501:20 later because of
   desktop-user.sh's first-boot chown job (org.xnu-wasm.home), which took 180 s (GPU boot) and 239 s (login boot 2). The job is
   gone; the list has the home (recursive).
4. **work/isa-login2.img**: clone of isa-login.img (still unbooted, 11-29 21:46), edited in a single-user guest (bi-site5) and
   halted. From the host: fsck_hfs OK; 46 of 46 folders of the list have owner and mode; all of /Users/xnu 501:20;
   disabled.plist = applekeystored, mobileactivationd, cryptexd (make-disk's default, so a GUI boot tests all three at once);
   interposer and trust cache as before; org.xnu-wasm.home.plist removed. It differs from a new make-disk image in nothing else meant.
NOT tested: the job off through disabled.plist in any multi-user boot (that launchd then has no such service name is inferred from
a bootout); any daemon with its home present; a whole make-disk run, the page's import of one, multiuser-standins.sh; of multiuser-prep.sh
only the awk line (read-only, 41 homes) and the plutil edit on the Mac; _logd's /private/var/db/diagnostics with 0:80 0750.

## airwgsl_js.wasm says what it is built from (browser/GPU fork, 2026-11-30 ~08:10)
work/m2w's default module was of 29 Nov 19:28 (found by the rebase fork: shaders.test 24/27). Rebuilt from source.sh's tree by the new
default.sh: source c4108fdede6a1fd5, sha256 dd8e6f55aac91235b86e58f01e326d63798360a59231bac082b30ef0f706c2cf;
shaders + present-format 33/33, replay 4/4. The number is a hash of the AirWgsl commit, the two patches and lib.rs (build.rs; in the checkout
source-id.mjs). shaders.test, replay.test, gpu.spec and pretranslate refuse a module that has another or none
(seen with the old one); run.mjs and the page do not check. Limit: cargo run on work/m2w/AirWgsl itself with older patches would carry
the number of the patches, not of that tree; use default.sh.

## The Metal plugin's IOSurface copies and a write in progress (browser/GPU fork, 2026-11-30 ~08:20)
The plugin copies a surface into its texture when the seed changed; the seed advances at the write lock (96e209d, and on this Mac), so
a copy during a write was final. Reproduced on the Mac with the arm64 plugin (tests/darwin/probes/surfcopy.m: writer in two halves
around a copy, around two, and around a GPU write): 3 of 4 wrong; Apple's own device 0 wrong. patches/xnulinux/0002: the
copies are keyed on the seed and the write-unlock count (the word after the seed in the client's shared page, found where the
exported IOSurfaceClientGetSeed reads the seed; if that code is not of the known form, the seed alone as before), and after the
plugin's own write-back on what it would be had nobody else written. 0 wrong with it, metalprobe as before.
Not run in the guest; two processes not tried; work/xnulinux and its dist are not rebuilt (my build: work/gpu-night/plug/b). build.sh
now applies each patch on its own (with an older tree it skipped all of them silently). src/AdrenoMetal/OfflineMetalFrontend.mm
has the same rule and is not in our bundle: left.
IOSurfaceYCbCrMatrix: on lavapipe the string goes to metal2vulkan's SurfaceYCbCrMatrix::from_attachment (BT.601, 709, 2020,
SMPTE 240M as 709, else 601), so a surface with a matrix is now converted with it instead of as BT.601: right by the source,
no pixel compared. On the host GPU backend YCbCr surface textures are still refused (nil), matrix or not.

## Multi-user on the fixed kernel: what existing logs support (perf fork, 2026-11-30 ~08:00, no boots)
Sources: work/bi-site3-mu.log (01:25), bi-site4a-mu.log (01:49), bi-site5-sd.log (02:01), all
after eaf2fe9 (the stack fix). No profile or kwemu counters exist for multi-user on that kernel; the
49/22/21/4 % host split above is pre-fix and single-machine-load-90, so nothing here measures where multi-user time goes
now. The single-user profile (21:45) says kwemu interpreter+dispatch ~45 %, kernel 21 %, JIT ~25 %, but single-user.
Supported by the logs:
- The crash loops are NOT off in the newest multi-user logs: cloudd, apsd, mobileactivationd, cryptexd crash
  16-17 times each in site4a (67 of 71 crash lines) and 12-16 in site3 (59 of 61), site5-sd has 8 (3 cloudd, 2 apsd). I
  cannot see from a log whether XNU_VM_PROFILE=1 was set.
- Process ids reach 1613 in site4a and 1088 in site3 (no bound on the share that is crash churn; the crash pids
  named are ~67 and ~60).
- Compiles: 39147 modules (14.9 s of main-thread compile) in site3, 64799 (25.2 s) in site4a, over
  1357 s of wall for site4a's input: 1.9 % main thread. Helper-thread CPU is not in that. Hypothesis, unmeasured: at
  the ~40 M host instructions per module seen in single-user (2^15 ABBA), 64.8 k modules are ~2.6 T
  instructions, so 0009 could matter more in multi-user than in the churn workload. It needs the A/B the coordinator
  planned (same kernel and image, quiet machine).

## The pipeline that stopped the guest for minutes (browser/GPU fork, 2026-11-30 ~08:00-09:00; no boot)
**What it was**: QuartzCore's fixed_frag_lph_cpf with fc_generic=1: one function for every layer kind, its parameters in buffers; 25 constants do
not reduce it. The IR has about 20,000 instructions (371 texture samples, the same number in the WGSL: nothing is
duplicated or unrolled). AirWgsl wrote each f32 add, sub and mul as a call of an integer soft-float library (its default,
Rounding::SoftFloat), and half conversions too; half of the text was indentation. The Mac's own Metal takes 0.4 s for it (it may hold parts ready).
**Numbers** (pipeline + module, content new to Metal, load 4-8; 64-bit Dawn under Node and Chromium 159):
| | WGSL | Dawn | Chromium |
|---|---|---|---|
| before | 4.45 MB | 95 s | 87.7 s |
| native + - * and host fast math | 2.41 MB | 9.5 s | 10.9 s |
| 71 specialized pipelines, all, before | 2.06 MB | 4.8 s (max 2.3) | |
| after | 1.70 MB | 1.8-2.0 s (max 0.27) | |
| the same from the pack, at the start (69) | | 0.58 s, then 0.04 s | 0.93 s |
The longest gap in the host's thread: 6 ms in the warm-up, 0.87 s for parsing the generic function.
**Changes**: patches/airwgsl/airwgsl-zz-host-math.patch (AirWgsl's Rounding::Native, admitted by its own self-test on the device; a
fast-math policy for the functions and half conversions), dedent, m2w_probe; host/gpu.mjs: self-test, asynchronous pipelines, recipes and warm-up; pretranslate writes
recipes and leaves the generic function out (XNU_PACK_GENERIC=1 keeps it). Default module rebuilt: source 21754753259e9542, sha256
9d630dd62c7be5f39d5885e797738e52bb8de34ebe5a5f4243b5ab12163b9c83. Translation caches of older modules do not apply.
Tests: shaders + present-format 43/43 with fast math and with XNU_GPU_MATH=exact (7 new ones of arithmetic against Metal,
one that the doorbell returns before the pipeline, one of the warm-up), replay 4/4, present.spec in Chromium,
AirWgsl's num tests 8/8. bitcast<vec2<f16>> would have been faster (7.6 s) but naga refuses it, so not used.
**Why QuartzCore asks for it** (its code, 25G83): MetalContext::draw takes the generic pipeline while the specialized one compiles, unless
ca_debug_options[89], which init_debug reads with getenv from CA_DISABLE_GENERIC_SHADERS (90 is CA_FORCE_GENERIC_SHADERS). Framebuffer fetch is
decided by -[MTLDevice isFramebufferReadSupported], to which our plugin answers YES (not by the GPU family, as I wrote before).
stage-host-backend.sh now sets the variable in WindowServer's launchd job (the plist edit run on a copy; not in a guest). isFramebufferReadSupported is left as it is.
**The pack's coverage**: what runs asked for, nothing else. 93 distinct requests, 19 of them generic; of the 74 others 69 translate here
(all of QuartzCore and SkyLight) and 5 have functions not on this Mac by name (3 CoreImage kernels made at run time, 2 probe shaders). All are WindowServer's, but for iconservicesagent's
3. Nothing was recorded of SecurityAgent or Dock: SecurityAgent opened no GPU in either boot, Dock did not start. A specialized
pipeline not in the pack costs its 28 ms on average (0.27 s at most), in the background. RenderBox (SwiftUI) is another matter: of its 82 functions 50 compile.
**CoreImage, scope**: ci_stdlib (228) and ci_filters (612) hold only visible stitchable functions (TYPE 5); in none is HASH the SHA-256 of its module. Letting
type 5 through the check is one line and not enough: the 3 kernels iconservicesagent dropped (12 dispatches) are refused for
air.linked_constants_signature with air.stitching_modules_signature, and their library lacks _lanczosDownH/_lanczosDownV. Either the kernels' AIR is whole
and the metadata can be ignored (to be read from a saved metallib of the next boot: not kept so far), or the host has to link
stitched graphs (newLibraryWithStitchedDescriptor), which AirWgsl does not do. Not estimated further without that metallib.

## Coordinator: goal and reporting rules from the owner (2026-11-30 ~08:50)
- Goal: full macOS 26.6 in the live page at ~30 fps (measured), Chrome, Mac host is enough.
- Keep logging here: each fork appends its own dated section; results are claims until checked, and say
  measured / inferred / not tested. State whether a result is production (live site) or an experiment.
- The owner will ask about the GPU path: two separate paths, see TODO.md's production-vs-experiments list.
- Owner's tweet draft claims not true yet: "full macOS", "26.2" (it is 26.6.2), "30 fps".

## The HID fork's GUI boot drew on lavapipe; isa-login3.img staged for the host GPU (browser/GPU fork, 2026-11-30 ~08:50; no boot of mine)
**Which backend** (read-only: its boot.log, frames, work/isa-login2.img): lavapipe. The image's XnuCpuMetal.bundle is make-disk's of 29 Nov (libxnu_m2v
33 MB with metal2vulkan's strings, libvulkan_lvp.dylib): XNU_GPU=1 on the host offers the host GPU, but the plugin in
the image decides, and nobody staged the host one. In the log no "[gpu] process" line (the host backend's first
message); WindowServer, Installer Progress and iconservicesagent looked for XnuDrm, which both backends do. So -cpu frames.
**No frame since 08:06:53**: not the pipeline freeze (it is in the host's WebGPU, and the host GPU was not used), and not
lavapipe compiling: WindowServer used 23 s of CPU between 08:09 and 08:45, and at 08:44 its threads all waited (run
loops, its server loop, worker threads on condition variables). Nobody asked it to draw.
**Why nobody does (loginwindow)**: its main thread is in the event loop, one thread in wait4 (tid 0xbf5, same pc and
frames in five samples, 08:09 to 08:44). My boot2 had the same thread (same pc and frames); its full ps of 07:30 shows
loginwindow's only child: 3043 /System/Library/CoreServices/UserAccountUpdater, uid 0, state S, 1.70 s CPU. That the login goes on
to Dock only after it, and that the HID boot's child is the same program, is inferred (its ps lists by name; not shown).
Next reading: kern.wasm_ustack of UserAccountUpdater.
**work/isa-login3.img**: clone of isa-login2.img, staged with stage-host-backend.sh (99dd454). Read back: host backend (libxnu_m2v 115,968
bytes, no libvulkan), the plugin with patch 0002, root-owned; CA_DISABLE_GENERIC_SHADERS=1 in WindowServer's job; /Users/xnu and its
files 501:20 (the image's owners list put them back after --from 501:20), analyticsd's home 263:263, disabled.plist
untouched (applekeystored, mobileactivationd, cryptexd). Bundle signature valid; not in the static trust cache (as in boot2, which loaded it).
**The plugin's dist is rebuilt**: patch 0002 applied in work/xnulinux, only Contents/MacOS/XnuCpuMetal compiled (build-bundle.sh's line; lavapipe and
the bridge as they were), tested in a copy (surfcopy 0 wrong, metalprobe), moved in at once; sha256 8896871b2e2f... (before cf965989b25d...,
kept as work/gpu-night/plug/XnuCpuMetal.old). Images made or staged from now on get it.
**Pack**: work/gpu-night/pack-login3 (a cache directory) and pack-login3.json: 69 translations and their pipelines, module 21754753259e9542; warmed in 53 ms here (Metal
has them). work/gpu-night/boot3/run.sh KERNEL_DIR IN OUT is the boot, not run. host/gpu.mjs now keeps what AirWgsl refuses (cache/refused: request and
AIR, local only) for the CoreImage question.

## UserAccountUpdater: what it is, why login stops there, and the class behind it (GUI fork, 2026-11-30 ~09:10; binaries, sources and other forks' logs; no boot of mine)
**Where it stops** (measured, HID fork's ginput boot on isa-login2.img, ASLR off, two samples 08:50:50 and 08:52:02, the same):
UserAccountUpdater (pid 440, uid 501, 1.71 s CPU): -[UAUSession runOnePlugin] -> ScreenTimeUAU's updateAccount -> -[STManagementState
applyDefaultUserPoliciesWithError:] -> NSXPC synchronous call, waiting for the reply. loginwindow waits for it in waitpid. (The GPU
boot's snapshot had uid 0 eleven seconds after the spawn: an earlier moment, the privileged phase.)
**Who should answer**: ScreenTimeAgent (gui/501, MachServices com.apple.ScreenTimeAgent*; that the call goes to .private or another of them
was not read). It crashed 19 times there, each launch, and launchd spaces its respawns by 1200 s: the message waits in the port.
**Why it crashes** (the class): every App-Sandboxed process dies in libsystem_secinit _libsecinit_appsandbox.cold.13, message "Reply message:
invalid container extension." (NotificationCenter, routined, geod, axassetsd, photolibraryd, widget and control extensions,
PlatformSSOToken, ...). secinitd's reply has no (or an empty) sandbox extension token. The only Sandbox calls our kernel answers are "0, nothing
done": containermanagerd makes call 5 (__sandbox_extension_issue; seen in the log; that its token is the one secinitd passes on is
inferred), libsandbox mallocs the token buffer, and takes 0 for "filled". So the token is whatever was in fresh memory, normally "".
Call layout from libsystem_sandbox's __sandbox_extension_issue (7 words at arg): class char*, kind (0 file, 3 generic, ...),
data char* (the path), flags, token out char* (0x3ff0 bytes), pid, pid version. flags bit 0 is answered in user space ("invalid"). Consume is call
6 {token, length incl. NUL, handle out}: 0 is accepted (the handle's top bit clear); release is 7.
**Fix (kernel, port/bsd-wasm/wasm_sandbox.c; not written, no boot allowed here)**: call 5 copies a token out (a NUL-terminated non-empty string, not
"invalid"), call 6 accepts it. Nothing is confined either way, as now. Other crashes in that boot have other causes: cloudd, nsurlsessiond,
syncdefaultsd (abort), rapportd (os_channel). An image workaround (the ScreenTimeAgent job off in launchd's override, as XNU_VM_PROFILE=1 has it)
would remove this one stop only; the next sandboxed service a login calls synchronously would be the next. Not made.
**When it runs** (disassembly, and this Mac): loginwindow reads four keys of domain "loginwindow" (any host, the user:
~/Library/Preferences/loginwindow.plist): SystemVersionStampAsNumber/AsString, BuildVersionStampAsNumber/AsString; it launches the helper
if UAULaunch says the previous build differs from the current one or the OpenDirectory record says migrated, and after exit
status success writes the four keys. This Mac has them (26.6.2, 25G83) and runs no updater; our account has none, so previous
versions are 0 (the GPU boot's log: "lastUpdatedSystemVersion = 0", arguments 0 26.6.2 0 25G83 standard notmigrated ""). The four keys are
not a file we should make by hand: they say that 14 new-user plug-ins ran (below).
**First login**: a plug-in is loaded for a new user only if it implements shouldRunForNewUsers (an inference: the selector at the call site is not named).
38 plug-ins; 12 return YES by constant (CalendarMigration, ControlCenter, FontBook, HomeFolder, International, Messages, MiniLauncher, NetAuth,
ScreenTime, Seeding, Settings, TextInputSource), DockUpdater and SpacesUpdater decide by code. Privileged work there: DockUpdater, FontBook,
ScreenTime (launches ScreenTimeUAUTool and waits), Seeding (seedutil), SpacesUpdater, TextInputSource. The user phase of the others was read only
as strings. Which of them blocks next is not known (they run after ScreenTimeUAU or beside it: not read).
**After it**: the only other child loginwindow waits for in its own code are FirstLoginOptimizer's tool (qlmanage; at the
login UI, for the last user) and MCX login hooks; nothing else waits with waitpid or posix_spawn in the login path. The order after the helper, from
log strings: continueLaunchWorkspaceAfterUserAccountUpdaterCheck (keyboard monitor, startup volumes, user information to multi-user management,
LFSMSetSessionUserInfo); Dock and Finder are launchd's. launchWorkspace's own steps before it: initgroups/setlogin, keybag and keychain,
persona, SLSPackages, session launcher registration, CloudServices.
**Confirms of dd21f13 in that boot**: analyticsd launched once and did not exit in the log (GPU boot without its home: 126 launches), securityd's lookup of com.apple.applekeystored was refused (the disabled
job really has no service name), the login went through the keychain step. Not shown: anything else of dd21f13.

## Frame-rate counter (browser/GPU fork, 2026-11-30 ~09:25)
host/framerate.mjs, in host/gpu.mjs, the page (`window.xnu.gpuStats().frames`, overlay off by default, ?fps=1) and Node (exit, each XNU_FPS s). Tests:
tests/gpu/framerate.test.mjs (3), tests/browser/fps.spec.mjs (Chromium 159: 60 fps for 92 frames in 1.51 s of
requestAnimationFrame; two frames in one task count as one shown; overlay off/on/off). The times are those of the submit; what
the compositor or the display adds is not in them. No guest frame rate was measured.

## WebGPU or no desktop (any-host fork, 2026-11-30 ~09:07-09:15)
Owner: WebGPU only, no software rendering. Page code and Chromium tests, kernel work/bi-site5; no image clones, not deployed.
- ?gpu=1 asks a throwaway Worker for an adapter and a device (web/compat.mjs probeGpu) before anything is downloaded. No API,
  no adapter, a software adapter (SwiftShader), a failing requestDevice or a lost device: the page stops and says which, and
  what to do (hardware acceleration, chrome://gpu, or remove ?gpu=1). ?force goes on. compat.html says it too.
  desktopBoot() is the one place that decides a boot wants the desktop: ?gpu=1 only, until desktop disks exist.
- Lost between that check and the Worker: an error with the same advice, after the download. Lost while the guest runs:
  a console line and the status line; the guest goes on. The Worker only hears of it when its loop yields.
- tests/browser/gpu-needed.spec.mjs 11/11. Real: headless Chromium without flags has no adapter; a real device destroyed
  under a running shell. Simulated: the rest. Six of its tests fail on the page without the change.
- Not measured: Chrome with acceleration switched off by hand, a GPU process crash, Windows/Linux/Android, a desktop guest.
- 46378e8 had my unfinished hunks in it for two minutes (two forks in the same files); 4c03aa8 took them out.

## The host GPU's executor, by class of failure (browser/GPU fork, 2026-11-30 ~12:00-12:40; no boot of mine)
From the GUI boot of 11:41 (bi-gui kernel, host GPU; its log read-only, up to 11:55): WindowServer 7964 batches, 7879 draws, 1 dropped, 1 batch
dropped. Its lines are one chain and one hazard: RGBA16Unorm (110) had no WebGPU format, so textures 174 and 180 never existed ("no texture", "nothing
bound"); and a 512x64 RGBA16Float was sampled in the pass that draws it. Closed as classes:
1. **Lifetime**: an object is its id within its process (a new process in an arena clears it), with what it is and the batch that made it. Released: kept for 8 batches for work recorded
   before (counted as `late`), then refused with "a texture (16x16 ...) released in batch N". Views hold their texture.
   Refused objects exist as such: each use says why, a pass on one is dropped once with its draws counted, an argument slot becomes empty (not: what it was before).
2. **Formats**: host/formats.mjs, the 139 values of MTLPixelFormat.h: 112 stored here (58 on a host without the optional features), the rest refused at creation with a reason
   (PVRTC, ASTC HDR, 4:2:2 video, XR sRGB, Unspecialized; private and YCbCr values by rule). 16-bit normalized formats native with
   texture-formats-tier1, else in half floats. BGR10A2 by exchange. Usages from the table (they were guessed: a target or storage flag a format cannot have made a texture that
   failed every batch). AirWgsl's table got BC, Depth24 and the fallback; a test keeps the two equal.
3. **Hazards**: from a pipeline's bindings, every draw and dispatch: a texture part that is a target, or is read and written by one call, is read from a copy made
   just before; use the other way by an earlier draw ends the pass and enters a new one; buffers likewise. Shared memory (linear
   texture and buffer, two buffers, a blit's destination): written back and read again in the middle of a batch. Queue writes no longer overtake recorded commands.
4. **Bindings**: empty or mis-shaped texture, sampler, buffer slots: zeros of the declared shape, counted. Views are made as the shader declares them (cube, array, 3D, 1D, one aspect).
5. **Account**: `drops` in gpuStats and Node's exit: by process and kind (format, lifetime, late, binding, hazard, pass, shader, pipeline, command, webgpu); the first of each kind and process saved
   whole (cache/drops/*.json: message, batch, pipeline, objects). Local only.
m2w_guest.c: getBytes and replaceRegion take texel and block sizes from the same table (a partial list before: whole strides for others, four times the rows of blocks).
Also: generateMipmaps (box filter), copies within a texture, unaligned buffer copies, dual-source factors; AirWgsl: reads of array, depth, cube, 1D and multisampled textures
(macOS 26's form with a read sampler was refused but for 2D and 3D).
Tests: tests/gpu/formats.test.mjs (7), robust.test.mjs (19), with the older ones 73; again without the tier-1 formats; robust and shaders with XNU_GPU_MATH=exact;
replay 4/4; Chromium present and fps specs. This boot's 25 shader requests with the earlier ones: 92 translate, their pipelines are made without errors (7 have functions not on this Mac).
No batches of the boot were recorded, so none replayed. A draw costs 9 us instead of 7 (Node, load 6).
Not proven: anything in a guest; a frame compared with the Mac's; multisampled targets with hazards; a write by two arguments of one dispatch to the same texture or buffer
(WebGPU forbids it: reported, not solved); stencil load actions and stencil copies; blocks' partial edges. AirWgsl's own tex test the_rule_claims_the_texture_families_only fails before and after.
Default translator rebuilt: source ec4175191d8d6247, sha256 de9259f9bc532e989ea6a4ec48f7d416e919f1501d24f62c92598dccb612d856 (older caches and packs do not apply: the module and the
device's features are in the keys; the features grew by the texture formats).

## Desktop boot: what its data shows, and -O1 after asyncify (perf fork, 2026-11-30 ~12:15-12:35)
Data: scratchpad hid/ginput/v3/out1 (kernel bi-sbx, kwemu 0001-0009, 2 GiB, -disable_aslr, host GPU,
XNU_FB_KEEP at 250 ms, two `log stream --level debug` in the guest, load 5-6). No profile, kwemu counters or JIT
counts in it: the split into interpreter/JIT/kernel/host and modules per minute are UNKNOWN for that boot.
- The guest thread is saturated: 33:01 user of 34:38 wall; V8's four helper threads 2:25 in all (7 %).
- The screen changed only in 20x20 px at (0,0), the spinning wait cursor, in all nine frame pairs
  compared (11:54-12:27). WindowServer submits 5428 batches a minute (90/s, 12-16 commands each) all that time.
  One ps sample (11:57:39): WindowServer 2:12.7 CPU, the next highest printed securityd 9.5 s, Finder 5.3 s. Estimate, not
  measured: 2:12.7 / 31716 batches = 4.2 ms each (an upper bound: it includes start-up), so up to ~38 % of one CPU.
- Most other processes' CPU was not printed (the script's ps is filtered). Launchd's console timestamps
  stop at 11:52 while the log goes on: minutes after that cannot be dated from it.
- In the window launchd spawned inputd 30, xprotectd 26, sharingd 25 times; AMPDeviceDiscoveryAgent crashed 17, rapportd 13.
- 209817 IOSurface selector lines (12 MB log; 7c7c0cb since limits them). PNG writing is ~2 ms per kept frame on this Mac:
  not the problem.
-O1 after asyncify (kernel only, post-link, bi-sbx; unoptimized reproduced byte for byte): ABBA, 4 runs a side,
load 5.5-6.2, all separate unless "~": churn wall -10 %, CPU -19 %, instructions -11 %; shell mix wall -16 %, CPU
-29 %; CPU-bound CPU -9 %, cycles -9 %, wall ~. -O2 (1 run each) is no better. Correctness: tests/guests 5/5 on both;
tests/memory rodata unchanged; the guest transcripts differ only in timings, pointers and line interleaving as far
as I compared (not proof). Not tested: multi-user, GUI, browser/memory32, snapshots. wasm-opt -O3 on kwemu.wasm: -3..-4 %,
ranges overlap: dropped.
Candidates by measured or bounded gain: (1) -O1 (measured above); (2) the wait cursor: a display cursor plane or
pacing of WindowServer's swaps (bounded by the ~38 % estimate); (3) a persistent JIT cache: main-thread compile was
1.9 % of a 22 min multi-user run and 3 % of churn, helper CPU 7 % here: bounded by that. Interpreted classes: none refused;
generic calls left: CNTVCT_EL0 (hand-back), DC ZVA, barriers.

## 2026-11-30: textures sampled with filtering (RGBA16Unorm in the Dock's draws)

Boot 2 dropped two draws: NoExactLowering [unorm16-filtering]. WebGPU filters no 16-bit normalized format, 32-bit floats only
with float32-filterable. Now: those 16-bit textures keep their own format (targets clamp and blend, bytes kept); where a
layout asks a filterable texture the host samples a float copy (host/gpu.mjs filterable: rgba32float, or 16float without
float32-filterable), made again when the texture's version changed. AirWgsl filters by fetches what the host cannot
filter (32-bit floats on such hosts, packed, XR, 8-bit sRGB, clampToZero): min/mag/mip filters, LOD from derivatives,
gradients, bias, levels, offsets, 1D/2D/3D; no anisotropy; cubes and depth still refused. The old
"known difference" cases lvlh and mini agree with Metal now.
Default translator rebuilt: source f43ef8d062d17ac2, sha256 e4c807a8fe505827d810b9b2771f900189740f68fc3c3fa30cec955f8e1a4595 (older caches and packs do not apply).
Tests: tests/gpu/filter.test.mjs (86 formats, nearest and linear, against the Mac's Metal, five feature masks),
tests/gpu/drop.test.mjs (XNU_DROPS=translation cache: the two real requests translate and make pipelines; the dropped
batch runs with synthesized objects and stand-in shaders), four masks each. Whole tests/gpu: 86 pass in each of default, no tier1,
no float32-filterable, XNU_GPU_MATH=exact; Chromium present and fps specs pass. Found by review, fixed, tested: a copy made for a draw into
its own target was taken as current by later passes.
Not proven: a GUI boot; the batch's real textures and shaders together; cost of copies in a desktop (stats.filterCopies counts them).
Without float32-filterable the copy has 11 bits, also for plain reads of it.

## 2026-11-30: KeyboardSetupAssistant's function tables, the capability table, the shader pack

The 6 draws refused in out7 (air.get_function_pointer_visible_function_table in RenderBox's uber_fragment) were no capability
mismatch: the device says no to function pointers and RenderBox obeyed (bit 15 of its shader state, has_function_table, is 0). The calls are
behind a global that a static initializer computes; AirWgsl kept such globals unknown when the module has a call through a pointer
that takes a constant-space pointer, so the dead branch stayed. Now such a call writes no constant space (as direct calls already):
the specialized function has no table call. All three requests translate and make pipelines. Not lowered: tables themselves (answered no).
Behind it: an indexed draw of a strip had no stripIndexFormat (WebGPU refuses the whole batch); fixed, tested.
Capabilities: gpu/metal2webgpu/guest/m2w_proto.h M2W_CAPS is the one table. The guest library installs its answers,
tests/gpu/caps.test.mjs requires answered yes <=> translates (probes in caps.metal), and asks the built plugin on the Mac: it may say
yes to nothing without a row. Was answered yes and is not so (now no): readWriteTextureSupport 2, argumentBuffers Tier2 (Tier1 is the
API's least), texture cube arrays, non-uniform threadgroups, texture swizzle and depth clip mode (both dropped silently by the plugin),
16 viewports (one is set), 32-bit MSAA, placement heaps, supportsFeatureSet: yes to any number. Contradictions settled:
supports32BitFloatFiltering and supportsBCTextureCompression are yes like their SPI twins. No answer can say no to these, still missing: argument
buffers (Tier1), [[primitive_id]], SIMD-group functions, clip distances, more than 10 storage buffers in a stage.
Pack: the caps were right (pack-login5 serves 14 of 14 of out2's requests). out7's 127 misses asked for other things than the lists I take the
pack to be from (reqs5 and out2's): 76 with functions or constants not in them (at least 5 for the function), 49 with other bindings or targets, 2 the same. Also: hits of pipelines warmed from the pack counted as memoHits (so "0 hits" was 0 to 17 of
144), requests.jsonl held misses only, and slots were in the order of the calls (127 requests are 112). Fixed: slot order, counting, recording of every
request, RenderBox's library, caps asked of the device (work/m2w/hostcaps.json is stale and serves nothing). Offline: pretranslate.mjs --check REQUESTS PACK.
A pack of out7's own requests serves 110 of 112 of them (2 functions are not on this Mac); the old list serves 3.
Default translator: source a89fe63643a94c8d, sha256 4efa4424b08a3cf66ddd35a46d55967757966f4ca2941dd74b48053eb8b19601 (older caches and packs do not apply).
Tests: 92 pass in default, no tier1, no float32-filterable, XNU_GPU_MATH=exact, with out2's and out7's drops; Chromium present and fps pass.
AirWgsl unit tests: 86 pass, 4 fail, the same 4 as without any of our changes.
Not proven: any boot. The new answers change which shaders frameworks choose.

## 2026-11-30: host GPU writes into guest memory (out10's corrupted shared cache)

out10: 'entsize_list_tt overflow' in every process, the first at 14:26:02, the same lists. The "no-copy buffer ... is not contiguous" notes are refusals (the
library returns NULL, no buffer, nothing written), and 37 of them are iconservicesagent's, 3 dock.extra's, up to there. But the class is a host write to an address
that is not (or no longer) the process's. What could (read in the code; 2 to 5 failed in tests/gpu/memory.test.mjs before, 1 in nocopy.test.mjs; 6 has no test):
1. Addresses of ordinary memory: kM2WTranslate walked the page table once (read access), wired nothing, and the host kept the number: for
   no-copy buffers it accepted, and for getBytes of 64 KiB and more. wasm_pmap.c moves a page when the kernel maps it and back
   when it unmaps it, and pageout gives pages away (compressor and swap are on): the write then lands on whoever has the page.
2. Read-backs under way when a process dies or a surface is freed: MAGIC was looked at when the batch began, not when its results came.
3. Nothing compared any address with the arena, a surface or its buffer (blits past the end, linear textures, replies).
4. A new process's arena at the same address took an old batch's results and done_seq.
5. Write-back of whole buffers: what the CPU wrote meanwhile was lost (inside the buffer).
6. Objects used in the 8 batches after their release were written back to memory that may be reused ("late" was 0 in out10).
Not it in out10: surface lock and merge writes, in-memory blits (cpuReadbacks, cpuMerges, syncs are 0).
In the minute of the first crash only iconservicesagent sent batches (1982 -> 2295; WindowServer stood at 503). In out7 it had no
GPU ("no user client"). So 1 (or 2) from iconservicesagent is the likely cause. Inferred: no address was logged, nothing reproduced in a guest.
Another thing that fits the time and was not looked into: Spotlight opened a new arena two lines before.
Now: the kernel tells the host of every arena and surface and takes it back before the memory goes (xnu_wasm_gpu_range: gpu_submit with arena 0, so no new import); the
host reads and writes guest memory through one place (need/bytes/writeParts in host/gpu.mjs), checked when it happens; refused: drop kind "memory", stats.memoryRefused.
Blits are checked against their buffers, buffers go back by changed words, a dead process's work is not run. kM2WTranslate answers for live
surfaces only (info version 2; an older kernel is not asked). A no-copy buffer over ordinary memory is a copy in the arena, filled and copied back by
the process itself; whole-page ones with a deallocator are left to the plugin (arena pages mapped there), as they were when refused.
An older kernel with this host: no GPU work is run, one log line says so. Kernel, host and guest bundle go together.
Tests: memory.test.mjs (sentinels everywhere outside; 7), nocopy.test.mjs (the guest library natively, guard pages; HEAD's library hands the host a foreign address), all
of tests/gpu 100 in default, no tier1, no float32-filterable, exact; Chromium present and fps. UBSan and Guard Malloc clean; ASan and TSan do
not run on this Mac even for an empty program, so the new locking has no race detector run. The kernel builds and links (work/gpu-night/bi); boot-iter.sh then ran it
without a disk for 120 s (that is what it does; I had not meant to start anything): it waits for its root device.
Not proven: any boot with a disk; IOSurface writes and arenas of a real guest through the new rule.

## 2026-11-30: boot 11's drops: linked functions, stencil, MPS and CoreImage kernels, VideoToolbox's kernel, cast views

AirWgsl is vendored (5801f98, third_party/AirWgsl; upstream's main is our pin, nothing newer). Its canonicalization is the link-and-lower stage
(link, specialize, static init, inline, SROA, mem2reg, fold, DCE) and runs in the page; no LLVM needed for what was missing:
- custom_fn.MTL_VISIBLE_FN_REF (icons): the guest dropped MTLLinkedFunctions and specializedName. Now sent (guest library, protocol), linked by
  name, inlined. Boot 11's 39 requests with IconRendering's own functions: 234 of 234 combinations of the right signature translate.
- "No attachment": the protocol had no stencil at all (attachment, states, reference): RenderBox fills paths by stencil and cover. Now carried;
  a pipeline without a fragment function gets an empty one with write mask 0. Stencil fills equal Metal's pixels.
- pointer-in-memory (MPS F7V...), pointer-aggregate (CoreImage samplers), stitching signature, HASH: passes and grammar. thread_index_in_simdgroup
  (wallpaper, VTMTSComputeFunction1x1): the attribute is declared and not read. Native write rounding: toward zero (measured on an M4 by upstream).
- cast views (RG16Float, RGBA8Unorm as R32Uint): a texture of their own kept equal by texel copies (stats.castCopies).
Every refused request and dropped batch of boot 11 passes offline (drop.test.mjs now replays the objects' own commands); requests saved without their links are
only covered as said above. Pixel gate tests/gpu/gate.test.mjs: own shaders per class against real Metal, all equal.
Scan of all 296 metallibs (gpu/metal2webgpu/scan/scan.sh, baseline.tsv, fails if a kind grows): stage functions 10783 -> 11133 of 15180
translate (visible functions, 8740, are not stages); none that worked stopped, 9155 of 9269 unchanged to the byte; the 436 changed or new were run through
upstream's refinement check: 340 hold on all seeds, 59 undefined inputs, 37 not checkable, no mismatch. It caught 47 regressions of mine before this commit.
Empty bindings (361777): all from RenderBox's uber_fragment textures 0, 1, 3 in the recorded requests; a general shader that branches on
the kind of draw. Not yet checked against RenderBox on the Mac.
Timing of boot 11: pipelineMs (111.9 s) is the sum over 977 pipelines of the wall time from asking to the promise, overlapping and including waits for the event
loop; what the guest waited is pipelineWaitMs, 22.1 s in 777 waits; translation 8.6 s.

## 2026-11-30: the language table, unbound slots

docs/shader-translation.md (design: one translator in the page, on the fly or from its cache; what pipelineMs is; why no separate bitcode step is built).
gpu/metal2webgpu/language/table.mjs: every builtin x type of MSL 3.1 (upstream's generator, run, 47379 forms) through this Mac's runtime compiler, the
translator and real Metal; table.tsv is the gate (about 8 minutes). First totals: 15026 forms are MSL: 4286 exact, 471 close, 139 differ, 2648 translated and not
run, 7392 refused, 90 Metal does not run. 6752 of the first refusals were names the intrinsics table lacked (it had macOS's libraries' only): 2743 names added,
no unregistered lowering is left. scan.sh: unchanged (11133 of 15180).
Unbound slots (361777 in boot 11, all RenderBox's uber_fragment in the recorded requests): on this Mac, with Metal itself, RenderBox draws its uber pipeline with fragment textures [0], [3],
[0, 3] and none bound (swizzled draw calls of a SwiftUI view): its own empty slots, zeros in Metal and here. No longer counted as drops: stats.unbound and the report name them.

## 2026-11-30: argument buffers

Patch 0008 (AirWgsl), m2w_args.h (guest encoders), M2W_FUNCTION_ARGUMENTS (op 16, new: the guest asks for a function's layouts), host withArguments. Design and
limits: docs/shader-translation.md. Encoder layouts (6 functions, a nested one, 4 descriptor lists) and 8 workloads equal real Metal
(tests/gpu/arguments.test.mjs): every member kind, pointers, by value, constant and run-time indices, per-thread structs, writes, setBytes, GPU-written
handles, draws with offsets. Scan: 11133 -> 11234; argument-buffer-* (211 functions) is gone, 101 of them translate and the rest are refused for something else (ray
tracing 18, simdgroup 13, pointers stored to device memory or given to a function to be linked 48, ...). None that worked stopped. The guest bundle must be rebuilt for encoders (an older one returns
nil as before); an older host ignores op 16. Not checked in a boot.

## 2026-11-30: the language table's "differ" is zero; textures, samplers and fragment functions run against Metal

gpu/metal2webgpu/language: forms rewritten to be defined (bit ranges, races, undefined lanes), element types known to the comparison, true values for what Metal's fast formulas are poor
at, textures of every kind, samplers, fragment functions, pull-model interpolants, own sampler forms (extra.metal): 7930 forms run (5387 before). 6926 exact, 473 close (most
units per row in table.tsv), 39 bounded, 1 approximate, 0 differ, 118 translated and not run, 7451 refused. Causes and fixes: docs/shader-translation.md. Patches 0009, 0010; host/gpu.mjs:
not-mipmapped samplers (lod clamp 0.25), samplers by binding type, multisampled textures checked before use. Scan unchanged (11234).

## 2026-11-30: what is not expressible says so everywhere

caps.test.mjs asks the built plugin for 23 objects no query offers: raytracing sizes came back non-zero, making one raised, mesh pipelines aborted, tile pipelines' handlers were never called,
sparse heaps and I/O queues came back as objects, counter sampling was answered yes. Now nil, with an error where there is a place for one (m2w_guest.c refuse_unoffered). Probes for
imageblocks, tile kernels, amplification, 64-bit atomics (docs/shader-translation.md, the table). Boot 12's drop (framebuffer fetch in 4154 primitives, RenderBox in iconservicesagent): the limit of 4096 was a
guess; 4154 primitives take 0.23 to 0.29 s: now 65536. Guest bundle must be rebuilt for the former; the wire format is unchanged.

## 2026-11-30: SIMD groups

Patch 0011 (AirWgsl src/sync/subgroup.rs), host/gpu.mjs requests 'subgroups' when they are 32 wide. Scan 11234 -> 11670; the 1032 refused for SIMD attributes or functions are gone, none that worked stopped; what is
behind them: bfloat 195 more, barrier uniformity 157, pointers 78. Language table, simd and quad chapters: 2120 exact, 41 close, 1 bounded, 0 differ (the rewritten forms give lanes in range).
Translation keys change (the feature list is in them): the pack must be rebuilt.

## 2026-11-30: function tables

Patch 0012, guest objects M2WFunctionTable and M2WFunctionHandle (a table is a buffer: no wire change). Four workloads equal real Metal (tests/gpu/tables.test.mjs: bound, in an argument buffer,
other types and no result, passed on; functions with constants); the guest's table object is made and released in the built plugin natively, the handles and setters are compiled only.
Scan 11670 -> 11917, calls through tables counted as lowered (no functions are linked in the scan): CoreImage's uber shaders 240 of 300, the other 60 want barrier operands. Not offered.

## 2026-11-30: the desktop in Chrome; boots 11 to 14 (lead)

Experiments (nothing here is on the live site, which is still 7f22d0a / bi-d3, 13:09):
- Boot 11 (Node, bi-d5): Dock with icons, menus, a text window; 82 crashes of four kinds; my disk-floor guard killed it at 60 min (I first reported a
  clean shutdown; wrong). Causes: sandbox state (34), MRS DIT (20), MobileDevice missing (19), Skywalk mapping (9). All four fixed below.
- Boot 12 (Node, bi-d6, fresh disk): Dock after ~15 min; the Dock's icons complete (linked functions, stencil); 4 crashes in 58 min, all
  VTDecoderXPCService (profile path longer than the 64-byte buffer; fixed in 121d0ef); 1 refused draw; "abc", Shift-D, backspace reach an AppKit text
  field; clean halt. Kept as work/isa-warm12.img.
- Second boot of that disk hung at a black screen (boot 13, also an earlier unclean one): launchd's dirs_cleaner could not clear /var/run on HFS+
  (EINVAL for ATTR_CMN_DATA_PROTECT_FLAGS, then no RENAME_SWAP), so logind saw the old didRunThisBoot marker. Fixed in patches/hfs/0001.
- Boot 14 (Node, bi-d9, second boot of warm12): Dock after ~6.5 min at load ~10 (cold was ~15).
- Pointer: positions were zero because our generated event layout had fixed-point where macOS 26 has doubles (2387814); guest-test 0.0977/0.5004/0.9775.
- Chrome (local preview on 8798, bi-d8, HEAD host and guest bundle, fresh login14 image, pack of 200 shaders): boot logo at 5 min, loginwindow
  frames at ~24 min, Finder desktop with menus, disk icon and full Dock by ~31 min; 0 page errors; loaded machine (other boots, 6-7 GB of swap).
  No frame rate yet (nothing was moving).
Kernel classes fixed on the way: kernel-visible memory of user/pageable mappings and Mach OOL copies over 32 KiB (patch 0109).

## 2026-11-30 (evening): the desktop driven in Chrome (lead)

Local preview (not live), bi-d10 (memory64, 2 GiB), host at d3b3618, the used disk work/isa-warm12.img, persistent Chrome profile (a private context
keeps OPFS in memory and its sync handle can't be reopened after a crash: harness, not page). Start 19:28:05: boot logo, loginwindow frames at 1:45, Dock at
2:30 (a fresh disk took ~31 min in Chrome), pointer moves with the mouse (p.mouse), frames: 55 fps while the busy cursor
animates, 34-39 while typing (counter, page). Apps: Finder window after ~8 min (login still running), Calculator opened by double click (window ~5 min
later), 7 x 6 = 42 by mouse, the Tahoe wallpaper drew, TextEdit opened by `open -a` and typed text (4 min later; lowercase is my test's missing
Shift). Wrong: a green strip at the top-left edge (0,0)-(11,176).
Memory: wired pages 87,903 (bi-d8) -> 45,555 (bi-d10: GPU arenas 16 MiB, fibers 64 KiB). 4 GiB DRAM panicked on bi-d9 (data ranges); patch 0110 coming.

## 2026-11-30: the wallpaper's green tile, keys, run-time texel offsets

Green strip: it is the first 512x512 tile of a 3840x2160 image (the strip's edges are that tile's at aspect fill), and boot 11 counted 39 refused dispatches of VideoToolbox's kernel of the
40 tiles: the first is made another way. XnuCpuMetal reads a surface's texture back whole after each command buffer, so a texture whose copy was older overwrote it. Host: only
what differs from the copy taken goes back (c6c6c75, tests/gpu/memory.test.mjs fails without it). The mechanism is shown by the test, that it is the wallpaper's is inferred: not seen in a boot.
Translation keys hold only what the translator reads of the host (1ae3efa): Chromium and Node have the same keys on this machine (tests/browser/keys.spec.mjs), so a pack made under Node serves the page.
Patch 0013: texel offsets computed at run time: scan 11917 -> 12094, none of that kind is left; five forms against Metal equal or close. The binding-location refusals of the scan are its own zero constants giving
two arguments one index (Metal refuses that specialization too): a scan with other constants was written and not run (the perf fork measures).

## 2026-11-30: CHECKPOINT, the desktop works in Chrome (tag desktop-in-chrome-2026-11-30)

What works (local preview in Chrome, not the live site; kernel bi-d11 = f0e06dc + work/xnu 6023558, xnu.wasm e707157275cb71d3, kwemu 5a9687b299c8bb69, patches kwemu 0001-0010,
hfs 0001, xnu 0001-0110; host d3b3618 with HEAD's kernel.mjs; used disk work/isa-warm12.img; KEEP these two in work/): boot of a used disk to the Dock in
2.5-4.7 min, clean shutdown and reboot with the windows restored, pointer, keyboard (Shift too), Finder, Calculator (7 x 6 = 42 by mouse), TextEdit (typed
text survived the reboot), System Settings, Safari's window, the wallpaper, 0 refused draws and 0 page errors, 4 GiB RAM.
Wrong: every action takes minutes; Terminal's shell exits (audit condition, being fixed); green strip at the wallpaper's top-left; pages in Safari untested (no
network in that boot). Measured speed: window drag 26 frames/s, busy cursor 55, Safari's window 6 min, Settings 7 min (2 GiB).
How to run: S=scratchpad site-x (bi-d11 + host as above), deploy/preview.mjs --port 8798, ?multiuser=1&gpu=1&fps=1&w32=0&XNU_DRAM_MIB=4096&XNU_BOOTARGS=-disable_aslr,
file isa-warm12.img, a persistent Chrome profile (a private one keeps OPFS in memory).
Owner's direction: checkpoint, then Terminal, then speed for a while (profile first, systematic fixes, several emulated CPUs, WindowServer, first-time work moved to
the disk maker if its correctness can be guaranteed); Postgres/Docker and stress tests after that.

## 2026-11-30: uploads of what changed

Evidence: RenderBox's saved batches bind a 64 KiB ring and a 1 KiB index buffer whole for 3 to 88 draws; Chromium's writeBuffer costs 5 us + 0.5 us a KiB here plus 14 us a small call in
the GPU process, a compare in JavaScript runs at 4.6 to 6.2 GB/s, so comparing 64 KiB is 11 us and uploading it 50. Decided: the host keeps what the GPU's buffer holds (it did, for
read-backs) and compares memory with it over the range a use can reach, once a batch; only differences go up. Guest versions cannot be sound (contents pointers are written without
a call), page write-protection costs a fault a page and needs every writer to go through the pmap (host read-backs do not): neither buys more than the compare costs. Ranges: from the
binding's offset to the buffer's end (a shader may index), index buffers and blits exactly; bounds from shader analysis left out until `compared` in the stats shows a need.
Textures uploaded whole again and again: changed rows and columns, up to 128 MiB of copies. setBytes and uniforms: pieces of shared buffers, one write each.
Proof: tests/gpu/upload.test.mjs, random programs (CPU writes, also of what was there before, blits, dispatches, draws, texture uploads, aliased buffers, two processes) equal real Metal bit for bit; six
mistakes made on purpose are each caught. Model frames, Chromium: RenderBox 65 -> 18 KiB, 0.56 -> 0.43 ms; WindowServer 3907 -> 60 KiB, 3.2 -> 1.4 ms. XNU_GPU_UPLOAD=whole: as before.

Pipelines: a batch that waits for one steps aside with its process's later batches (in order); other processes' batches run meanwhile (stats.asides). Not only pipelines could: a wait for a read-back still
holds all. tests/gpu/order.test.mjs: order within a process, two waiting, a process that ends while it waits, whose error is whose. pipelineWaitMs is now what each process waited, not what all did.

## 2026-12-01: the green strip, full arenas

Not proven: the strip's cause. Every boot known to show it has the 16 MiB arenas (bi-d11 too: 7ca8da8 is in it), which fits a copy that failed. In boot 11 (64 MiB) (39 dispatches refused) the whole of the image
was green (0,135,0) and in boot 16 (39 run) only its first 512x512 tile (0,255,0): zero YCbCr, a tile nobody filled in the copy that was drawn.
Found on the way and fixed: (1) translate answers 0 while the process has not touched a page, so a large surface went through a staging copy of the whole region, 17.7 MB here, which a 16 MiB arena
cannot hold; (2) the plugin marked such a failed copy as done, so it was never tried again (patch 0003). Now pages are touched and the question asked again, the staging copy goes by bands of rows,
and a failed copy is tried at the next use. These are faults of the code in any case; only a boot says if one of them is the strip.
XNU_GPU_CAPTURE=NAME (process name or pid): says for each copy of a texture 1024 wide or more which 512x512 tiles of the memory hold anything, each dispatch with its textures, and keeps the batches with
their buffers (up to 1 MiB each, 256 MiB in all, guest data: local only) in cache/drops/capture-*.json. One run settles whether memory's tile 0 is empty before the copy (a writer is missing) or after.
Arena segments: a full arena asks the kernel for a contiguous segment (selectors 3 grow, 4 release; info version 3). The kernel part is 96b9676 (bi-d15); with an older kernel nothing changes. The two halves have not run together yet.

Boot 17 (bi-d15, guest bundle with e6111f8, host e730deb): no strip, 0 "arena full". What its 117 capture lines say: 39 dispatches of VTMTSComputeFunction1x1, each preceded by a whole write of the
R8 (bpr 4096) and R16 (bpr 8192) planes of a 3840x2160 surface and followed by a read back of what changed. All 156 copies are "surface" (in place), none through the arena, so the fix that acted is
the one that touches pages and asks again (inferred: the first copy is the one that would have been refused); neither bands nor segments served these copies. The first tile is in memory after
dispatch 1 in both planes, and every later write carries it.
Cause: the failed copy of the 17.7 MB plane, as good as established. 17694720 is that R16 plane (8192 x 2160) and nothing else's size here; the R8 plane (8847360) fits a 16 MiB arena; the failures were
exactly two (a write and a read would be two), boot 16 has 389 batches and boots 11 and 17 have 391; the strip was one tile, the first. The strip's red and blue are 0 throughout and its green lies
near what luma of the good frame with zero chroma gives (Y+135; mean difference -2.8, worst 31): luma there, chroma lost, not all zeros as in boot 11. Weak points: that fit is crude (950 of 1650 pixels
saturate; on the rest the slope is wrong, the display's colour matching is not modelled); boot 16's command count is also 2247, where two lost one-command batches would make 2245; why only the first
copies failed in boot 16 (something touched the pages after them) is not known; and boot 17 changed kernel, guest and host together, so it does not separate the fixes. Correction: "tile 0 takes another path"
was wrong. The 39 dispatches are tiles 0 to 38.
Not checked: the last tile (column 7 of the bottom row, 40th) is empty in the last read of WallpaperAgent's capture; no 40th dispatch is in any boot (39 in 11, 16, 17). The frame cannot show it: at 1024x768
the image is cropped to source columns 480..3360 and that tile begins at 3584. It may be written by the CPU after the last read, or be missing; a wider display or a capture of VTDecoderXPCService would say.

## 2026-12-01 morning: the speed audit's plan (lead)

Owner: audit the approach, profile the slow parts, optimize aggressively, correctness first. State of the evidence, biggest first:
- Login storm: 233 runnable threads, one core; TextEdit's process used 12 s CPU while its window took minutes (perf boot 3).
- WindowServer at priority 79 uses 69-80 % of the core whenever the wait cursor is on screen (boots 4 and 5, 480 s in 11-12 min);
  boots 2 and 3 were with the display asleep. TextEdit itself is at 47 (foreground) with the display awake; priority donation works.
  Cause to fix: no cursor plane, the beachball is composited in software.
- Guest's display slept after 10 minutes, the machine after 1 (fixed in 1613245; the Chrome desktop check froze on that).
- bi-d15 crashed in NECP (RB tree) when Safari loaded a page (first run with many flows). No page has loaded yet.
- Emulator: 0020 growth policy -7..-8 % ns, 0021 flush filter: 82 % of range flushes ignored on shell+tools; synthetic process-switch cost 7-25 %;
  0022 safety fix; 0023 (large ranges) not gated. memory64 = memory32 in Chromium.
- SMP: shared memory costs nothing on one CPU; user share 59 % (74-84 % to the Dock, 50-54 % settling/TextEdit); bounds 1.4-1.7x (2 CPUs), 1.8-2.3x (4).
- Snapshot/resume of a settled desktop (Virtualization.framework's way): started today.

## 2026-12-01: a cursor plane (no guest booted by me; needs a kernel build and a desktop boot)

Why WindowServer draws the cursor itself (QuartzCore 25G83, read in lldb from a process of mine; shared-cache addresses):
- `IOMFBDisplay::begin_cursor_update` (0x18a93e178 +184..+292) starts the hardware cursor only if bit 8 of +0x388 ("supports detaching") is set, or the display
  has a dedicated plane (`IOMFBSupportsGPLite`, not read on a virtual machine), or SCL (only chip 0x8140). `AppleDisplay::update_display_limits` (0x18a6c0bb8
  +2160..+2244) clears that bit if `IOMFBNumLayers.MaxNumLayers` <= 1. We published 1. `supports_cursor` (0x18a9361d0) is that state machine's state (+0x6520 != 0);
  SkyLight `SLCADisplay::supports_hardware_cursor` (0x187101e9c) asks it and else keeps its cursor window. Nothing else refuses: `hw_supports_cursor` is 1 unless the
  preference CAUseSWCursor is set; frames and interval go down whole (`set_cursor`: the wait cursor is animated by CoreAnimation's cursor thread), up to 128x128.
- The plane's layer is the property `CursorPlane` (SInt8; AppleDisplay's constructor +3860) on a virtual machine, else 1. Old traces agree: swap 1 turns off layers 0-2 (not 3).
- On a virtual machine `detach_layer` (0x18a946474 +128) refuses at once (0xb): only the cursor uses planes. There CoreAnimation also says the cursor's hot spot: IOSurface selector
  0x2e (id, the image's x, y, w, h, hot x, y), which Apple's paravirtual display reads; now kept.
- The cursor thread (0x18a8e617c) opens the display again and swaps layer 1 alone, paced by VSync: our driver had one VSync client (the second would have taken the first's).
Done: XNUWasmDisplay.cpp: MaxNumLayers 3, CursorPlane 1, layers 1-3 -> `xnu_host.fb_layer` (geometry, surface, seed, hot spot; nothing if unchanged), 4 VSync clients, planes off when
their client goes. Boot-arg wasm_fb_cursor=0: as before. wasm_fb_trace=1 logs plane set/moved/off at 1, 2, 4...; =2 each. host/planes.mjs: the state and the composition (Node's files:
over a copy of the last scanout). web/planes.mjs: in the page each plane is an element over the canvas, WebGPU or 2D, moved by a style; the cursor's follows the page's
pointer at once (the guest's place counts when it agrees, or 1 s after the last move) and the browser's own pointer is hidden meanwhile. `xnu.planes()`; XNU_FB_TRACE=1 logs each change (page and Node).
Not as asked: host/gpu.mjs does not blend planes into its blit. A plane there would be shown only when the Worker's kernel loop yields, and the page's pointer could not move it.
Tests: tests/gpu/planes.test.mjs 9 (position, clipping, alpha, scaling, formats against a reference), tests/browser/planes.spec.mjs (Chromium's screenshot against compose(), pointer).
Both kernel files compile for both address-space layouts. tests/darwin/probes/planeprobe.c: single-user probe of the driver and of IsVirtualDevice.
Not proven: that WindowServer uses it in the guest; IsVirtualDevice there; the CPU it saves. A kernel with it needs this host code (a new import).

## 2026-12-01, 07:13 to 09:05: Safari, Terminal and the hardware cursor in Chrome (lead; local preview, not the live site)

- First try of Safari (bi-d15, net=1): window 310 s after the click (two other desktops running), typing works, Enter crashed the kernel at 07:36
  ("memory access out of bounds" in necp_client_global_tree_RB_REMOVE_COLOR). Cause (kernel fork): host/kernel.mjs random_bytes, the kernel's only
  entropy, was a 32-bit LCG in doubles with a 419-byte loop after 15,177 bytes: equal uuids and ids. Fixed 19bd57f (crypto by default; XNU_SEED=n for a proper
  seeded generator). The live site served the old one until today: redeployed 07:57 with only that function and the matching source archive, and verified
  (the most frequent 16-byte block in 64,000 random bytes: 10 times before, 1 after, both kernels, with the control against the live site before the deploy).
  Anything made in guests before holds predictable values (keys, TLS identities).
- Second try (bi-d17: cursor plane 57532cc + kwemu 0022; HEAD host c47112e; warm18 with no sleep timers; 4 GiB; net=1): Dock ~2 min after start,
  menu bar and clock at 4 min; "layer 1 set" and 6354 cursor images on the plane against 4653 GPU frames; WindowServer 13 s CPU in the first 3.5 min
  and 7:10 in 37 min (boots 4 and 5: 478-583 s in 11-12 min). Safari's window 182 s after the click; example.com loaded 12 minutes after Enter (07 to
  08:43), over the network through the preview's wisp proxy; no crash. Terminal: login with the set-user-ID bit, zsh prompt, commands answer in seconds.
  Load average 104/182/234 at 37 min uptime: the login storm lasts that long. Shutdown clean in about 1 min.
- Wrong or open: the guest ran with a display-sleep timer of 10 min and a machine-sleep timer of 1 min until today (1613245; warm18 has them at 0);
  "WindowServer is the top cost" was the software wait cursor and is fixed as above; no measurement of what the 12 minutes of the page load were.
- Checks built: tests/desktop (smoke test; its last steps never ran to the end), bi-d17/d18 full lists pass, bi-d16 is out (kwemu 0021 bug).
- Try-out for the owner: work/try17 (site-d17) on port 8803, isa-warm18.img.

## 2026-12-01: snapshots, stage 1 (Node, no GPU)

Before: `--snapshot-save/-load` (b0c19b4, 11-29, tried on one multi-user cli boot: 240 MiB, resume 0.8-1.2 s; no test; `--snapshot-load` never sent
`--input` any more since 89842dd). It cloned the disk over `--disk` before checking anything, and checked only the two wasm hashes.
Now (d0: "Snapshots: ..." commits, tests/snapshot): one file, sha256, stamp, disk clone or in place (used once), refusal before any change, else a normal boot; kernel export
`xnu_wasm_resumed` (port file handed to the kernel fork, in bi-d18, not in main's port/ yet) runs clock_wakeup_calendar; that also makes
libcorecrypto's process generator reseed (5 s of CLOCK_MONOTONIC, disassembled). Single-user on bi-d18: all passed (see b8779b2, 72342e9).
Measured: save 132 MiB (480 MiB of 8 GiB memory not zero) in 3-4 s, reads all of linear memory: 7-8 GiB footprint while saving; resume 0.3-0.9 s.
Not done: multi-user resume (the reference boot hung in a by-name curl without an alarm: not snapshot related, the boot was ended), first-draw control, kills that hit (4 of 10 did).
S2 reading: host/gpu.mjs keeps each object's creating command (`o.raw`, < 64 KiB) and buffers are guest memory; what a replay lacks is the contents of textures without backing and library bytes.

## 2026-12-01, 09:05 to 10:20: several CPUs first (owner's decision); state of the agents (all experiments, nothing live)

- Owner: multi-core before everything else. SMP agent (branch smp, smp-tree, bi-d19 port sources): the SMP kernel boots single-user on 1, 2 and 4
  CPUs (IPIs, cross-calls, per-CPU timers, shootdowns); smprace 9 cases pass on 1/2/4 CPUs also with fuzz seeds; 5 macos cases and net-multi-user
  pass on 2 CPUs (same crash kinds as bi-d19). Three put-in shootdown faults are all found by tests/smp.
  Numbers, noisy (load 4-9): two CPU-bound awks 4.95-5.4 s on 1 CPU, 3.1-3.3 s on 2 (1.6x); four shells of short programs 19.4 s on 1, 16.7 s on 2 in
  one pair, 12.5 to 26 s in an earlier one under others' load. "2 CPUs slower on exec-heavy work" (reported to the owner at 10:08) is NOT established.
  These runs used kwemu 0022, which tears LDP/STP pairs between CPUs: no Objective-C result counts before 0023.
- kwemu 0023 (pairs single-copy atomic): 0022 tears X, W and Q pairs in all nine two-Worker tests, 0023 in none (2 and 4 CPUs, M5, Node). Not committed;
  the checker run was cut off. Open: 16-byte CASP/STXP against plain 16-byte readers; IC IVAU epochs (count first); Chromium Workers; sharing fuzz.
- Snapshots: Node text boots save (132 MiB, 3-4 s) and resume (0.3-0.9 s) on bi-d18, single-user only; host GPU state saved and rebuilt on a new device
  in Node/Dawn on synthetic scenes. Never done: multi-user, any GPU guest, Chrome. The save reads all linear memory (being changed). Waits for a gap.
- Stack switching instead of Asyncify: studied, dropped (docs/stack-switching.md): 0.5-3 % of a desktop run, and it breaks snapshots and fiber migration.
- Ahead-of-time compile (tools/kwemu-aot, private tree): over the block JIT in Chromium 159 on synthetic programs 1.3x (25 functions), 2.8x (400),
  4.2-4.7x (1500), jitbench geomean 0.85 (direction to be confirmed). One session's functions cover 77 % of another's instructions: a recording may
  only order the work. Deciding measurement: a replay of recorded macOS code.

- 2026-12-01 10:53, CORRECTION: kwemu 0023 (pairs) as in object c1c88617 is WITHDRAWN. On the SMP kernel with 4 CPUs dyld aborts in 4 of 5 boots (47-49
  crashes); none with 0022 (11 boots), none with 0023 on 1 CPU. Cause not known; its tests did not start further CPUs as the kernel does. The tearing in
  0022 stands (two-Worker tests), so every several-CPU pass on 0022 is provisional. IC IVAU counts from the counting object (same source) are discarded.
- 10:18: the account's weekly limit (resets Dec 6, 13:00 New York) stopped the SMP, snapshot and AOT agents; agents run again since 10:46. SMP's 2-CPU
  net-multi-user run was cut off (no result). Uncommitted and unverified on main: the snapshot agent's sparse save (tools/xnu-node/snapshot.mjs, run.mjs,
  host/gpustate.mjs, tests/snapshot, touched.c) and the AOT agent's replay (tools/kwemu-aot/replay*, trace.mjs).

- 2026-12-01 11:15-11:21 (SMP agent, branch smp ba5c02f, Node, kwemu 0022, experiment): macOS's desktop on 2 emulated CPUs: Dock 99 s after start, menu bar, wallpaper
  and icons right (picture looked at by the lead), 0 crash lines, process CPU 199 % (busy or spinning: not separated). One run; the same boot on bi-d19, 1 and 4 CPUs
  was still running, so no speedup of the desktop is known. 0022 tears pairs: no correctness verdict.
- Interleaved timings 11:10-11:14 (5 rounds, quiet, medians in s; bi-d19 / SMP 1 / 2 / 4 CPUs): 4 parallel shells 3.66 / 3.94 / 2.38 / 1.78; 4 parallel awks
  5.58 / 6.48 / 3.19 / 1.72; alone 0.92 / 0.99 / 1.06 / 1.10 and 1.35 / 1.57 / 1.60 / 1.54: one thread alone is 8-20 % slower. kwemu 0023 bad in 9 of 15 boots.
  net-multi-user crash lines 21 / 24 / 32 (1 / SMP 1 / 2 CPUs; cryptexd 4 / 5 / 11, not explained).

- 2026-12-01 11:24-12:15 (SMP agent, Node, kwemu 0022, isa-warm18 clones, 4 GiB, one run each; scratchpad smp/runs/dk-a.txt). Seconds: Dock after start / TextEdit
  visible after open / Safari visible after open (opened ~5 min after the Dock): bi-d19 70 / 97 / 197; SMP kernel 1 CPU 83 / 135 / 256; 2 CPUs 53 / 28 / 44;
  4 CPUs 151 / 21 / 38. Load 5 min after the Dock (1-min average): 246 / 271 / 212 / 199. Crash lines: 4 CPUs AccessibilityUIServer 30, ControlCenter 19, dock.extra 5,
  heard 4 (signal 6); none printed for the others. 4 CPUs: user 71-86 %, lock 5-15 %, idle 0. Not repeated; pairs tear in 0022. Owner paused the work at 12:20.
  Limits of these numbers: "visible" is lsappinfo's list, not a window seen; host load at the start ~4.3 for bi-d19 and 1 CPU, 1.5 and 2.0 for 2 and 4 CPUs (flatters them).
  35 of the 4-CPU aborts name one lazily named class, 19 are ControlCenter without a reason, the rest heard: not explained. kwemu 0023 variant A (only the simd128 flag)
  fails in 4 of 6 boots with several CPUs. Process note: the SMP agent killed its own scripts by name match at 09:37 (hit its own shell) and 12:17; by pid only from now on.

## 2026-12-01 evening to 12-02: snapshots, stage 2: pages in use; the desktop saved and resumed in Node (snapshot agent)

- Committed 0c79ae5: the save looks only at 16 KiB pages that were ever touched (tools/xnu-node/touched.c, a Node addon over
  mach_vm_page_range_query) and writes the file as it is made (XNUWSNP2: 8 MiB zstd parts, textures read back one at a time, header at the end).
  Single-user bi-d18 (tests/snapshot/boot.test.mjs --cycles 1, all passed): 382-408 MiB in ~2600 runs -> 131 MiB, saved in 0.66-0.85 s
  (was 3-4 s), resumed in 0.37-0.57 s. tests/snapshot/memory.test.mjs: 8 GiB memory, 256 MiB used: the save makes 84 MiB more resident;
  its control (XNU_SNAPSHOT_SCAN=1, everything read) makes 4715 MiB resident and fails, so the test can tell.
- Bug found in the uncommitted change and fixed before the commit: single-user without network or GPU runs the kernel's synchronous fiber
  loop, which does not wait for a Promise; run.mjs awaited the (now async) save, so the file was written but run.mjs never exited and the guest
  ran on. The save core is a generator now: saveSnapshotSync (no GPU) or saveSnapshot (awaits texture read-backs). boot.test's tar line gets
  a fixed file time (its gzip size followed the clock: 109/110/111 bytes, a false FAIL).
- The desktop (work/snapdesk/run.sh save|resume|fresh NAME; bi-d18, Node 24, 1 CPU, 4 GiB, host GPU, cp -c clone of isa-warm18, XNU_FB every
  500 ms; every run under work/.timing-lock; console lines stamped with host time, frames copied as fb.png changes):
  - save1: Dock 117 s after start; then 20 min (guest 1-min load 100 -> 262 -> 5.9); save 10.8 s: 3776 MiB of memory in 34376 runs + 420
    textures (199 MiB) -> 939 MiB file (zstd -1) + an APFS clone of the disk. Snapshot kept: work/snapdesk/snap (+ snap.b92000aea247.disk).
  - resume (two runs): "resumed" 7.7 / 6.5 s after the process started (restore 5.2 / 4.3 s, of it GPU state 0.43 / 0.31 s; the rest is
    reading and checking the 939 MiB file and instantiating), first command's output 13.8 / 11.7 s. First frame after the resume against the
    saved one: 72 px differ, all in the clock's minute (res1); 2111 px in res2 (the clock, the date and the Dock's calendar: it crossed midnight).
  - input: HID events (XNU_INPUT_EVENTS, pointer path + 12 keys) typed "hello resume" into TextEdit's new document in both resumes (res2:
    window up first, then keys, title "Edited"; res1: the keys went out during the launch because the marker matched the echoed command line;
    still all 12 arrived). osascript answers "can't open default scripting component" (all runs), so the check is the picture.
  - TextEdit (`open -a`, then the first frame with its window; lsappinfo "visible" in brackets): res1 57.6 s (42), res2 32.3 s (51);
    fresh boot after the same 20 min (fresh1) 84.1 s (29). Calculator: fresh 182 s (lsappinfo); resumes: not seen (res1 and res2 were both
    stopped by the 2 GiB disk floor, res2 after 290 s without a Calculator; frames capped at 400).
  - From process start to a TextEdit window: resume 44-71 s; fresh boot 1429 s (Dock 126 s, the 20 min, then 84 s).
  Limits: one fresh run, two resumes; host load 3-6 (another agent's desktop boot overlapped res1 and save1); fresh1 crossed midnight
  (widgets and a beachball right before the open), so its 84 s is not a clean comparison; lsappinfo's "visible" disagrees with the window
  by up to 50 s and is not usable as the measure. Calculator not measured on a resume.
  - Not the GPU: a resumed host GPU warms the 534 pipelines the save run's shader cache recorded (all started at once: their creation
    times sum to 2.2-3.2 million ms, the longest 7-11 s), but draws waited on pipelines only 3.3-3.5 s in all (fresh boot: 13.2 s, 198
    warmed from pack-login15). The 32-58 s of a TextEdit launch on a settled desktop is the guest's own work at 1-CPU emulation speed: a
    resume removes the 20+ minutes before it, not the launch itself (that is items 1-3 of TODO 0).
- Multi-user (tests/snapshot/boot.test.mjs bi-d18 --mu --cycles 1, macos-cli clone, 1 GiB, --net; 02:27): save 988 MiB in 6690 runs ->
  286 MiB in 3.8 s; resumes 1.06-1.59 s, "1 connections reset". Passed: frozen-again identical, files, the probe's memory, no clock back,
  mach_absolute_time stood still and continuous time/calendar moved by the gap (2297 / 2972 s), one-shot timers once, the periodic timer's
  rate, TCP open -> reset, random numbers and uuids differ between resumes, other RAM refused, power cut, a cycle, fsck clean, used up.
  5 FAILs, none a snapshot fault as far as the logs show: B and net (both resumes) differed from the reference only by daemon noise
  ("Process[N] crashed: cryptexd/cfprefsd/mds. Too many corpses", "Failed to open swap file 2", also in the reference) and by `defaults`,
  which hung on cfprefsd in the reference and in resume 1 alike; resume 2's /tmp/bg.txt hash differed (a background writer of 1000 lines
  that B waited for 90 s at most; not shown whether it had finished). The test now drops those noise lines, checks the network by its
  answers (ping, nc, HTTP 301, by name 200, address, DNS server, launchctl, id) instead of the reference's text, and waits 300 s for bg.txt;
  re-checked against the same logs (B and net pass), not re-run (another agent's series held the machine; each run waited ~10 min).
- Chrome path (plan; nothing built yet). What Node has that the page lacks, and what replaces it:
  1. Which pages to save: no mach_vm_page_range_query in a page, and reading untouched pages makes them resident there too (the control above:
     +4.7 GiB). Structural answer: the kernel knows; an export listing DRAM's free pages and the kernel VA nothing maps (vm_page free queues,
     the pmap), so both hosts save what the guest uses rather than what the host touched. Needs a kernel build (port/), then one test in Node
     comparing it with touched.c's answer (every page in use must be in the kernel's list).
  2. Where the file goes: OPFS through the Worker's FileSystemSyncAccessHandle (web/worker.mjs already has one for disks); the container
     format moves from tools/xnu-node/snapshot.mjs into host/ with the fs and compression passed in (zstd in Node; in Chrome
     CompressionStream gzip, or a wasm zstd), so the parts, header and checks stay one code.
  3. The disk: lazydisk.mjs's OPFS overlay (index + appended blocks): a save records the overlay's length and index hash ("inplace", once)
     or copies the index (blocks are append-only, so a copy of the index plus the length is a clone).
  4. Request and resume: a { type: 'snapshot' } message to the Worker -> k.requestSnapshot (the page's kernel loop always yields: GPU or net);
     ?resume=1 restores before boot(), gpu.load() on navigator.gpu, showAgain() on the canvas; the stamp adds the site's build id and
     the adapter's facts (another GPU or browser is refused, as in Node).
  5. Test: tests/browser (Playwright, local preview only): single-user page, save, reload, resume, the same answers; then the desktop.

## 2026-12-01 21:00 to 12-02 01:05 (SMP agent; experiments, nothing live)
- kwemu 0023's failure EXPLAINED and fixed: V8 13.6's Liftoff (Node 24.22, arm64) computes the memory64 address of v128.load*_splat as
  mem_start + uxtw(index) (low 32 bits). simd128 made LLVM build REV16/32/64 from a stack copy with load8_splat; CPUs 1.. of the SMP kernel have
  kwemu stacks from kmem_alloc, above 4 GiB in about half the boots (failing boots: 0x148da0000, 0x1e81c8000; good ones below 4 GiB), and REV
  stays cold (Liftoff): dyld's REV32.8B of libperl's fat header gave "unknown". Path: fence did not help (A 6/8 bad); JIT off still bad;
  --no-liftoff 0/8; guest probe of vector REV showed byte 0 zeroed; Liftoff machine code showed the uxtw; plain-wasm repro (Node 26 right).
  0022's JIT LD1R used load*_splat too. Committed patches/kwemu/0023 (6b5016d): no load*_splat, pairs/Q in one access, 16-byte CASP/STXP under
  the lock, test/smp in a kernel's layout (fails on the old objects). Gates in the patch header; 20 4-CPU boots 0 aborts against 20 on 0022.
- Branch smp: page-table fence (d6b3199), log (1f55a8d). Desktop medians (3 complete runs each, timing lock, load 1.5-4.4), Dock / TextEdit /
  Safari s: 1 CPU 102 / 124 / >=296; 2 CPUs 77 / 25 / 47; 4 CPUs 114 / 7 / 29. 0022's 4-CPU crash kinds gone in 5 boots. analyticsd signal 11
  in every boot on every kernel incl. bi-d19 (not SMP). NEW open bug: 2 of 6 4-CPU boots ended with "rpc: two callers" (host/smp/rpc.mjs).
  CLI: one thread on the SMP kernel 9-11 % slower than bi-d19 (0023 adds nothing visible).

## 2026-12-02 01:05 to 03:55 (SMP agent; experiments and local preview only)
- rpc "two callers": a test (tests/smp/rpc.test.mjs) shows two holes of the old host/smp/rpc.mjs (arguments written before the claim; a
  re-entered serve() made the call twice and left the slot DONE); fixed with a claim, a SERVING state and a report of the call in flight
  (smp 7992fd0). 15 4-CPU desktop boots since, none ended so; which hole the two failures were is not shown.
- Why the Dock is later on 4 CPUs (profiles and lock counters, smp-log): the one kernel lock is held 49 % of the time on 4 CPUs (29 % on 2),
  CPUs wait 187 s for it per 330 s (35 s on 2); rpc waits (disk reads mostly) run under it, 18 s; handoffs are cheap; 10x longer spinning
  changed nothing measurable. Not fixed: needs less kernel time under one lock and code shared between CPUs.
- kwemu 0024 (main 74eacb9): tests reject any v128.load*_splat in kwemu's objects and in every module the JIT emits; test/smp moves threads
  between CPUs. Chrome 158's V8 runs the splat repro right.
- Chrome on 2 CPUs (?cpus=N in the browser host, smp a598066, local preview): Dock and Finder run 412 s after the console prompt, but the
  screen stays on the boot logo (GPU frames stop): no app-open times. 1 CPU same build: userspace panic "Failed to open /Search". Open.
- 2026-12-02 04:00-04:50 (SMP agent): Chrome display "freeze" on 2 CPUs: CPU 0's event loop measured (XNU_LOOP_WATCH) turning ~70 times a
  second after the first 3 min and no GPU read-back polled, so a blocked loop was not the cause. The host GPU moved to a Worker of its own
  anyway (smp dc9395b; every CPU calls it directly): 4388 frames by ~11 min against 192, menu bar and disk icon seen at ~13 min; then the
  guest crawls (date 25-56 s, ps > 80 s) and no app window was seen. Chrome app-open times: not measured. Kernel-lock work (item 3): not started.
- 2026-12-02 09:20-10:20 (SMP agent): Chrome, same pristine image over HTTP ranges: bi-d19 1 CPU prompt 229 s, Dock 446 s after it; SMP 2 CPUs
  220-240 s / 260-422 s; the owner's try17 site (bi-d17) 177 s / not reached by 711 s. The slowness is not SMP and not this tree's host; the 12-01
  "Dock ~2 min" was a picked file with a persisted overlay (warm boots) and is not reproduced here. Disk over synchronous XHR: ~1.2 ms a request,
  17 % of the time. No fix made yet; Chrome app times still not measured.

## 2026-12-02: what a TextEdit launch on the resumed settled desktop is made of (snapshot agent)

Setup: bi-d18, Node 24, 1 CPU, 4 GiB, host GPU, a settled desktop snapshot with boot-arg `wasm_prof=1` (work/snapdesk/snapS: saved when the
guest's 1-min load fell below 8, 27 min after the Dock). work/snapdesk/run.sh resume + in/launch.txt: 60 s idle, `open -a TextEdit`, 100 s,
60 s idle with TextEdit open, kill it, open it again. Per phase: `ps` CPU per process and `kern.wasm_prof` (user instructions per program,
pc samples, calls), dumped by a launchd job (ProcessType Interactive: the console's shell is clamped to utility QoS and took 20+ minutes
to print under load); host: `node --cpu-prof` (1 ms), XNU_SMP_M; window = first frame with >= 60000 more near-white pixels (watch.mjs, raw
PPM frames: PNG compression of the frames had been 10 % of the host's time, my own instrumentation). Profiled runs p3, p4 (settled; p4
overlapped a 75 s kernel build), p1, p2 (an earlier snapshot saved at load 40: not settled, shares only). Symbols: prof-report.py with lldb
(this Mac is 26.6.2 25G83 like the guest).

Where the time goes (launch 1, open -> window; p3 240 s, p4 303 s with the profiler; shares of the guest thread's host time):
- **User code emulation 82 %** (in kw_run, XNU_SMP_M; cpuprofile: kwemu 59-60 % + JIT code 22-23 %). Inside kwemu: the op interpreter
  (runOps) 22 %, dispatch (kw_run) 13 %, `Cpu.lookupSlow` 10-11 %, block decode 5-6 %, the rest < 1 % each. JIT compile: 846 modules,
  248 ms (0.1 %). 1700-1900 thread switches and ~600 user TLB flushes per second.
- Kernel 4-5 %, flat: scheduler 1.1-1.3, IPC 0.5-0.6, VM 0.5-0.6, code signing (sha256) < 0.1, file I/O 0.1; no function above 0.35 s of 240 s.
- Host JS 10.5 %: the host GPU 6-7 % (gpu.mjs), console 1 s, disk reads 0.6-0.9 s. Shader translation 1 %, GC 0.4 %, idle 1 %.
- GPU: draws waited for pipelines 3.1-4.2 s in the whole run.
By process (user instructions over the 100 s after the open; p3 / p4): **WindowServer 19.2 G of 28.4 G (68 %) / 17.3 G of 23.5 G (74 %)**,
TextEdit 1.8 / 1.0 G, secinitd 1.1, Spotlight 1.0 / 0.6, Dock 0.5 / 0.35, iconservicesagent 0.5 / 0.3. ps CPU agrees (WindowServer 141 / 164 s
of 174 / 195 s). Settled idle before the open: 7 G instructions per 60 s (routined 2 G), WindowServer absent.
**WindowServer's own time: 55-60 % is os_log fault backtraces** (`_os_log_impl_flatten_and_send` -> `os_log_backtrace_*` -> dyld image UUID
lookups: forEachLoadCommand 25 %, getUuid 9 %, forEachImageTextSegment 8 %, _NSGetProgname 6 %, serialize 5 %, uuid_compare 4 %), the rest
CoreAnimation render updates (prepare_layer, find_named_object, shape math). `log stream`: one fault per frame, "(IOSurface)
IOSurfaceQueryTransactionList got non-success return from kernel" (173 in 20 s with the caret blinking). Cause: our IOSurface user client
answered selector 0x3d (query transaction list) unsupported; it was called 131072+ times in one boot. So about 40 % of all guest
instructions during the launch were a log message about our driver.
WindowServer composites continuously while anything moves (the spinning wait cursor at (0,0) and the Dock icon during the launch, the
caret afterwards): presents 37-47 per second at the end of the runs; the console shell starves meanwhile.
TextEdit itself: 55 % of its instructions in `getMethodNoSuper_nolock` (Objective-C method lookup slow path).
Second launch (TextEdit killed, opened again): window 94 / 89 s after the open (p3 / p4), WindowServer again 62-67 % of the instructions.
Fix 1 (ours, cheap): IOSurface selector 0x3d answered with success and zero transactions (port/iokit-wasm/XNUWasmIOSurface.cpp; kernel
bi-d18s = bi-d18 + that file). The faults are gone (`log stream`: none) and WindowServer's samples are CoreAnimation only. Launch times,
window after the open, unprofiled, under the timing lock (s; launch 1 / launch 2): before b1 94.4 / 42.6, b2 92.6 / 60.3; after a1 84.2 / 52.5,
a2 142.1 / 59.8. **No gain**: WindowServer used the same instructions (14.3-16.7 G per 100 s) and drew more frames instead (presents 27.9 k
against 20.6 k in a run; 45-47 per s at the end of both). Limits: two runs each; before and after are two different snapshots (one boot
each), whose background work differs (secinitd 3.3 G and iconservicesagent 1.7-2.5 G in the after runs); unprofiled runs are 2.5x faster
than profiled ones (94 s against 240 s): shares above, not times.
The CPU profiler slows the launch about 2.5x; wasm_prof=1 is on in all of these (its cost not measured).
Fix 2 tried, not valid as run: the display's whole rate at 15 Hz (boot-arg changing the timing, the IOMFB refresh interval and the VSync
timer; kernel bi-d18r). Launch 1 / 2: r1 89.3 / 21.8 s, r2 38.1 / 22.8 s, WindowServer 3.0-5.1 G instructions instead of 14-17 G, 12 frames
per s. But the frames show WindowServer chose another mode for it: the UI drawn at 2x (a 512x384-point desktop), no wallpaper (black), so
there was less to draw and TextEdit's window filled the screen. Not comparable. Next try, not finished: the mode stays
60 Hz and only the VSyncs come at 15 Hz (boot-arg wasm_vsync_hz, kernel bi-d18v).
  The VSync-only knob (kernel bi-d18v) booted to a normal desktop at 60 Hz mode with wasm_vsync_hz=15 (normal scale in its frames), but its
  snapshot was stopped before the save: the owner asked for speed results in Chrome only (2026-12-02), so it is to be measured there.
  These are all Node numbers: they narrow the cause (WindowServer per-VSync compositing), they are not the speed result.
Ranking (TextEdit launch on a resumed settled desktop, 1 CPU) and the fixes it points to:
1. WindowServer, 62-74 % of the guest's user instructions while the app launches: it composites once per VSync (60 Hz) whenever anything
   moves (the wait cursor, the Dock's icon, later the caret) and never keeps up, at priority 79 above the app. Of that, 55-60 % was the
   IOSurface fault logging (fixed, but the time went into more frames, no launch gain measured), the rest CoreAnimation per frame. Lever:
   fewer frames (VSyncs at 10-20 Hz: boot-arg wasm_vsync_hz, being measured; the 15 Hz whole-mode try cut WindowServer to 3-5 G instructions
   and the second launch to 22 s, but on a changed display mode). Estimate if it holds: WindowServer 3-4x less, launch up to 2x faster.
2. Emulating cold code: kwemu outside compiled code ~50 % of the host's time (interpreter 22, dispatch 13, lookupSlow 10-11, decode 5-6),
   compiled code 22 %; ~600 user TLB flushes and ~1800 thread switches per second. Levers: whole-function/ahead-of-time compile of the shared
   cache (TODO 0.3; launch code is mostly first-run), ASIDs so a switch keeps lookups warm (lookupSlow + decode: up to 15 % of the host time).
   Not ours to change today (kwemu, other agents).
3. Smaller: TextEdit spends 55 % of its own instructions in the Objective-C method lookup slow path (getMethodNoSuper_nolock: the shared
   cache's preoptimized method caches not used?), but it is 4-8 % of the launch; host GPU code 6-7 %; the kernel 4-5 % in all, no subsystem
   above 1.3 %; JIT compile 0.1 %.
Runs that overlapped other boots: p4 (my kernel build), saveS (another agent's desktop: Dock at 573 s instead of 127). saveS2 and saveV
were paused (SIGSTOP) while another agent held the timing lock; saveV first held the lock itself for its settle (released on request).
- Chrome snapshots, step 1 designed, not built: the kernel says which linear memory holds nothing needed (export, called with the guest
  stopped at a fiber switch, one CPU: no locks needed). From port/osfmk-wasm/wasm_pmap.c's model: (a) DRAM pages on a free queue
  (vmp_q_state VM_PAGE_ON_FREE_Q / _FREE_LOCAL_Q / _FREE_LOPAGE_Q) whose bytes are at their own address (wasm_pgmeta.home == 0);
  (b) every DRAM page whose home moved into the kernel map's range (its own address is stale: the bytes live at the KVA);
  (c) the kernel map's dynamic range outside vm_map entries (descending into submaps), since kernel VA that no page was entered at is
  still used by pageable kernel buffers inside entries. Everything else is saved. Test first in Node: every page touched.c says holds
  non-zero bytes and the kernel says is unneeded must be (a)-(c) by construction; resume with the kernel's list must pass boot.test.
  Then: the format into host/ (fs and compression passed in), OPFS sync handle in web/worker.mjs, lazydisk overlay index + length as the disk
  stamp, ?resume=1, tests/browser on the local preview.

## 2026-12-02 Disk reads in Chrome: an OPFS read cache under lazydisk (disk agent)
- Design (web/diskcache.mjs, wired in web/lazydisk.mjs and web/worker.mjs lazyDev; ?cache=0 turns it off): 256 KiB granules of the
  virtual disk, fetched on first touch (read-ahead 1..16 granules after a sequential streak), appended to an OPFS data file, with an index
  file (granule -> slot, header = size + hash of 16 sampled blocks, so another image under the same key resets it). Under the write
  overlay, so writes win; works for a picked File, a URL and a .dmg (it caches inflated bytes). Capped at min(8 GiB, free quota); a failed
  write or refused handle turns it off (reads go on uncached); only one image's cache is kept. tests/diskcache.test.mjs (Node, fake handles
  + a real UDZO .dmg): random reads/writes vs a reference, reopen, other image, cap, failing handle, torn index.
- Quota (Chrome, measured): a file truncated to 24 GiB charges 24,576 MiB to storage.estimate() usage although du shows ~4 MB on disk
  (holes are sparse on disk but charged to quota), so the single sparse disk-sized file was not used.
- Single-user boot, picked file (the owner's path), bi-d19 build, headless Chromium via Playwright, `cp -c` clone of isa-warm18.img,
  one run each (boots 1 and 2 on one profile), lock held; 27.5k reads, 418 MB wanted by the guest in the prompt + `cat /usr/bin/*`:
  | | prompt | commands done | time in disk reads | source reads |
  | ?cache=0, boot 1 / 2 | 2.86 / 2.59 s | 5.64 / 5.11 s | 4.11 / 3.82 s (0.14 ms per read) | 27,570 |
  | cache, cold | 2.35 s | 3.36 s | 1.91 s | 1,178 fills, 1.03 GB fetched (2.5x what was wanted: read-ahead) |
  | cache, warm | 1.33 s | 1.84 s | 0.30 s | 0 |
  So the picked file costs ~0.14 ms per block read (FileReaderSync on File.slice), not 1.2 ms like HTTP ranges; the warm cache cuts disk time
  ~13x here. Limits: tiny boot (the shell, not the desktop), one run per cell, a local SSD file; HTTP ranges (the live ?disk=URL path) were
  not re-measured, there the saving should be larger (1.2 ms per request, 105k requests) but the cold read-ahead cost is the open question.
- Not done here: smp tree port. Needs: web/diskcache.mjs copied; the `cache` option and rc/readBaseC/stats edits in web/lazydisk.mjs (it
  differs from main's by the urlSource timing patch: a hand merge); the 3 edits in lazyDev/boot dispatch in web/worker.mjs and `cache:` in
  web/main.mjs boot message; diskStats buffer 64 -> 128 bytes.
- Multi-user desktop boot with the cache (cold + warm, Dock via `pgrep -x Dock` polling, tests/browser/disk-cache-bench.mjs --dock=1):
  started, not completed: no boot finished in the time I could wait (the profile's cache stopped growing at 768 MiB), so no Dock numbers.
  Untested whether the bench's multi-user prompt detection (`phase ready`) is right for this page; open.

## 2026-12-02 Guest VSync rate vs app launch, real Chrome (vsync agent) - INCONCLUSIVE
- Kernel work/bi-vs (HEAD port sources: IOSurface 0x3d + boot-arg wasm_vsync_hz; built by work/bi-prefix/vs.sh from d18v.sh, boots single-user in Chrome).
  Driver tests/browser/vsync-launch-bench.mjs (headed Chrome, picked `cp -c` clone of isa-warm18.img, multi-user, gpu, 4 GiB, 1 CPU; window seen =
  white-pixel jump in screenshots; `--prefs 1` writes Reduce Motion/Transparency prefs for xnu at the console prompt, untested).
- One run each (timing lock held, but machine load average ~8 from other agents' boots):
  | wasm_vsync_hz | prompt | Dock | open -a TextEdit -> window | 2nd launch -> window |
  | 60 (control) | 47 s | 95 s | 376 s (open returned 329) | 178 s |
  | 30 | 62 s | 214 s | not seen in 400 s | not seen in 400 s |
  The 30 Hz run was slower at Dock already (before any VSync-dependent launch work differs much), so it was dominated by load/noise, not by
  the rate; no conclusion on lower rates. 20 Hz and the Reduce Motion/Transparency variants were not run: waiting for the timing lock took ~2 h.
- Not measured: any speedup from lower rates; no default changed.

## 2026-12-02 Whole-function compile (AOT) of macOS code: replay of recorded processes, run-time snapshots, compile Worker (AOT agent)
- Traces of real guest processes (tools/kwemu-aot/trace.mjs, recording kwemu on bi-vs, Node desktop, TextEdit launch on a settled
  desktop): every address space switched to after `TRACE name` is recorded (pages at first use, changes at each slice start, slice
  registers and counts). Three bugs had to go before replays were exact: aliases (two VAs of one host page must stay one page),
  pages changed while their accessed bit was clear (kwemu sets it itself: checked again at their first fill in a slice), and the
  replay harness's PAC keys (the kernel's are zero; PACGA results differ). Now every checked trace replays equal slice by slice
  (40 quick traces, WindowServer 240 M instructions, an AppKit app 927 M, a 201 M one), JIT and interpreter.
- Node 24, replay of the same trace, ns per instruction (pass 1 = cold for the JIT; the AOT module compiled beforehand and every
  function called once with cpu 0 so V8 compiled it: what a compile Worker does), quiet host:
  | trace | JIT pass 1 / 3 | AOT from a recording of that run, 99 % cover, pass 1 / 3 | AOT from a run-time snapshot (second boot) pass 2 / 3 |
  | q9 (201 M) | 5.29 / 4.38 | 4.79 / 2.75 (all: 4.69 / 2.48) | 5.35 / 3.15 |
  Loaded host (load 7-10), WindowServer 187 M: JIT 8.12 / 6.72, AOT 7.88 / 4.94; app 927 M: JIT 7.82 / 7.03, AOT 4.95 / 3.61.
  So warm whole functions are 1.4-1.95x the block JIT here; cold only 1.0-1.6x (Liftoff code, tier-up). Chrome: queued, see below.
- What made the run-time version good (q9 warm 10.4 -> 3.15 ns): units are functions (call and indirect-jump targets), loop
  heads only as alternative entries (return sites as entries split functions: 25 MB modules, 3.5 M entries), the BL closure of the
  decoded code in the same module (direct calls), executed code only (F.full units were 25 % slower, 2.5x the words), and
  recording decoded blocks as runs of consecutive pcs (a superblock follows jumps; taking [pc, pc + 4n) lost code: 575 k hand-backs).
- Built (kwemu: tools/kwemu-aot/aot-0024.patch on 0001-0024, worktree work/kwemu-aotp branch aot): a registry per CPU in memory the
  host gives (kw_aot_area), modules with no registry address in them (link table and table base as imported globals, lookups read
  the table from the CPU), arrival counting and decoded-code recording in tier.run, kw_aot_snapshot (spec with words, read from
  guest memory now), kw_aot_translate (translate only), kw_aot_reset/link/register. Host: host/aot.mjs + aot-worker.mjs (Node and
  browser): a snapshot after a kw_run every 4 s doubling to 60 s, the Worker's own kwemu translates it and V8 compiles it there,
  the module replaces the previous one. Live in a Node desktop (bi-vs + work/bi-aot2/kwemu.wasm): desktop drawn right, Dock 3.3 min
  after start (nice 15, others' load), 3 modules (3.6 k / 6.7 k / 9.8 k functions, 13 / 27 / 35 MiB, translated 0.8-1.6 s and compiled
  1.2-2.8 s in the Worker, installed in 5-15 ms), 4.4 G of 21.5 M entries ran compiled within minutes. Limits: later snapshots failed
  (scratch too small: fixed in bi-aot3, not run yet); validates (~0.3 per entry) and hand-backs (~20 % of entries) are high; no app
  launch time yet (TextEdit not visible in the time waited, no JIT baseline under the same conditions).

## 2026-12-02 Chrome snapshots: save and resume in the page (snapshot agent; EXPERIMENT, local preview only, not deployed)
- Committed 26658ec (container format moved to host/snapfile.mjs + host/fasthash.mjs; Node and the page share one path for parts, header, checks;
  boot.test.mjs bi-d19 --cycles 1 passes under Node 24, format.test.mjs passes; note boot.test must run with Node 24: Node 22 cannot compile the kernel)
  and a0769ee (web/snapshot.mjs, OPFS save, lazydisk seals, `{type:'snapshot'}` / xnu.saveMachine(), ?snapshot=1 / ?resume=1, tests/browser/snapshot-chrome.mjs).
- Design as built: pages = every non-zero 16 KiB page of the whole wasm memory (no kernel-side list; the scan of 8 GiB took 4-9 s, so the
  step-1 plan's export was not needed); parts gzip by CompressionStream, 4 in flight (one at a time: 66 s, 4 at a time: 46 s total for the save);
  checksum host/fasthash.mjs (no incremental SHA-256 in WebCrypto); the file machine.snap in OPFS, written as machine.snap.<id>.part then moved over.
  Disk stamp: lazydisk's overlay is NOT append-only (a block written again is rewritten in place), so a length is not a stamp. Instead the overlay
  is sealed at the save (token + index and data lengths in an `epoch` file); after a seal a rewritten block gets a new slot, so the sealed prefix
  stays intact; a resume checks the token and lengths, cuts the overlay back to the seal, and the snapshot stays reusable. The stamp also has the
  kernel and kwemu content hashes, a hash of the host/web code, boot options, mode, adapter (vendor/architecture/device) and the GPU's features
  and limits; any difference: "not resumed: why" and a normal boot (checked: another XNU_DRAM_MIB is refused). The kernel needs the yielding fiber loop to
  take a request: ?snapshot=1 / ?resume=1 set XNU_YIELD=1 (GPU or net boots yield anyway). The cursor, console tail, last framebuffer and network
  flows are in the file; the page's xnu.saveMachine() / xnu.resume carry the answers. No button: main.mjs has no DOM.
  A resume needs the same disk file picked again (the base is read from it; its name/size/date key the overlay).
- Chrome numbers (installed Chrome, headed, GPU, picked file, isa-warm18 clone, load average 3-10 from other agents; resume run under the timing lock):
  - single-user (?single=1): save 8.4 s (252 MiB of memory -> 85 MiB file); resume 0.93-1.04 s; same answers (shell variable, file written before the save
    present, file written after it absent), 3 resumes of one snapshot.
  - desktop (multi-user, 1 CPU, 4 GiB DRAM = 8 GiB wasm memory): boot to Dock 354 s (loaded machine), TextEdit opened once (836 s under load 10), quit, 60 s
    settle, save 46 s with the guest stopped (3.8 GiB of memory in 31046 runs -> machine.snap 846,012,253 bytes = 807 MiB; scan 4.2 s, GPU state 3.1 s; overlay
    65 MB beside it). Resume: file picked -> "resumed" 7.7 s (restore 7.2 s, memory 6.8 s of it), first GPU frame 7.8 s, the saved desktop on screen
    (screenshot matches the one taken at the save) 7.8 s. `open -a TextEdit` on the resumed machine: window 192 s after the command (open returned at 99 s),
    no crashes. That TextEdit time is slow, one run, load average 3-5: not a result about warm apps; Node's resumes saw 32-58 s on a quiet machine.
- Left: TextEdit-on-resume needs a quiet-machine repeat; save time is dominated by gzip (CompressionStream ~60 MB/s per stream; a wasm zstd or fewer
  bytes via a kernel-side free-page list would cut it); a second resume of the desktop and the multiple-resume case on the desktop were not run; no UI button.
- 2026-12-02 13:55 (AOT agent), continued: gates with -Dkwemu-aot on aot-0024.patch: unit tests 147 + 147 pass, the AOT block fuzz
  32,463 programs 0 bugs; new test "a64 jit aot: a guest store into a compiled function takes effect" passes and FAILS (expected 4,
  found 2) with the word check in validate removed. Snapshots made compact (runs, not a word map: the 4th snapshot of a desktop had
  run out of scratch), not yet run on a desktop (work/bi-aot3/kwemu.wasm on bi-vs). The Chrome replay comparison (q9, WindowServer,
  an AppKit app: JIT vs AOT from a recording vs AOT from a run-time snapshot, headed Chrome 158) is written and queued
  (work/aot/run-q9.sh, jobs-q9.jsonl -> work/aot/q9-chrome.out, `node work/aot/sum.mjs work/aot/q9-chrome.out`) but never got the
  lock in ~3 h of queueing (a first try failed on an unserved import, fixed). So the deciding measurement is Node-only so far.

## 2026-12-02 kwemu: rebase onto upstream c17c6b7 (step 0), memo of exec generations (lever 2), threshold (lever 1) (speed agent)
- Base: clone work/kwemu-jit branch `up24` (worktree work/kwemu-up) = upstream c17c6b7 + our 0001-0012, 0018, 0019, 0023, 0024 (7 commits). Dropped as superseded by upstream 07f198b/c28018f/01567f9/d43fc9b:
  0013, 0014 (FP/vector), 0016, 0017, 0020, 0021, 0022 (our regions/chaining: upstream's chained exit validates by exec-TLB generations, no chain_gen); 0015 (integer NEON ld2/st4) not ported; old 0007 dropped.
  Patch files generated and verified to rebuild up24's tree: scratchpad ns/out (NOT yet in patches/kwemu, Chrome gate not met).
- Gates (Node unless said): unit tests 155 x 6 configs, both atomics settings (only pactest.elf missing, as before); no-splat check; test/smp 4 CPUs all tests incl. migrate and simd_rev at liftoff/turbofan/dynamic, also with KWEMU_JIT_CHAIN=1;
  SMP kernel 4 CPUs in-t.txt: 8 boots 0 bad (p0024 object 4/4); 1 CPU 3/3 each; macos cases shell-basics/tools/net-apps/memory-pressure pass; desktop boot in Node reaches Dock+Finder (analyticsd crashes as on p0024).
  Host caps (host/kernel.mjs, uncommitted): bits 6 (fused FMA probe), 7 (tail calls), 9 (chaining) so upstream's chaining/FMA are used.
- Chrome (headed, picked file, multiuser, 4 GiB, 1 CPU, load 7-12 from other agents, lock shared): control p0024 (t18) vs rebased (up1), dock / TextEdit window 1 / window 2 seconds:
  t18-1 196/702/265, up1-1 258/978/(lost), t18-2 127/318/88, up1-2 124/383/157. Rebased is slower in both pairs on launches (+20 % and +74 % window 2); Dock equal in pair 2. Not a clean A/B (load differs per run).
  Node desktop, 500 s: guest instructions retired p0024 67.3 G, rebased 49.7 G (chaining off 40.7 G; load differs). So the rebase does NOT win here; suspects: our dropped NEON/FP inline work (0013-0015) in WindowServer, V8 tail-call chaining.
- Lever 2 (branch `memo` in work/kwemu-memo, on up24, commit daad2c6 + uncommitted lookupSlow tweak? no: committed): exec-fill generations memoised by (vpn, host page, epoch), kept over kw_set_pgd; ABI kw_flush_tlb_range_pgd (kernel must report PTE changes of every space; off until first call; off with atomics);
  kernel side behind -DXNU_WASM_KW_PGD_FLUSH (port/osfmk-wasm/wasm_user.c, uncommitted). Unit tests added; mutants (host ignored, no epoch bump on code store/mark eviction) fail them. Node net-apps: page walks r 983k -> 495k, hand-backs 1.03M -> 0.41M. Not measured in Chrome (no lock time).
- Lever 1: kernels for thresholds 2^10..2^16 on p0024 (bi-spd-t10..t16) and on up24 (bi-spd-u10..u16) built, Node screen on p0024 all pass (jit compiles in net-apps: 2^18 388, 2^16 938); not measured in Chrome.
- Bench: tests/browser/kwemu-speed-bench.mjs (copy of vsync-launch-bench with 1500 s window cap), work/spd-run2.sh (fair lock). A launch takes 5-16 min under load; the old 400 s cap cut a run.

## 2026-12-02 05:15-16:35 SMP agent: the owner's Chrome baseline, TextEdit times, disk calls outside the kernel lock
- Harness: smp tests/browser/chrome-desk.mjs (real Chrome, Playwright channel chrome, headed, image picked by setInputFiles, persistent
  profile = OPFS overlay kept) and desk-window.py (TextEdit window in the screenshots; every hit checked by eye). Bugs found in it on the way:
  osascript's quit did not end TextEdit (second launches of round 1 void), macOS reopened TextEdit at login on reused profiles (first
  launches of round 2 void), the reopen check matched its own echoed command; all fixed (38de030).
- Dock after the pick: bi-d19 1 CPU 146 / 138.5 / 149 s; SMP 1 CPU 165 / 125 / 115; 2 CPUs 121 / 136 / 128; 4 CPUs 151 (load 2-7). The
  owner's ~2 min reproduces on all kernels; cold vs warm overlay hardly matters. Numbers and limits: smp docs/smp-log.md (188ca0c).
- TextEdit window, first / second launch: bi-d19 1 CPU 235 / 235 s; SMP 1 CPU > 300 / 215; 2 CPUs 125 / 45; 4 CPUs 100 / 20 (no read cache);
  4 CPUs with main's read cache ported (smp 1e509a1) and warm: 20-35 / 10-20 s in 4 runs. 4 CPUs is where apps open fast.
- Disk calls without the kernel lock (smp a7426fb): measured neutral in Chrome (lock held 39/28 % before, 30/29 % after; app times equal);
  kept. Lock held ~45 % in the first 5 min of a 4-CPU boot, ~20-35 % later.
- Dropped by the owner and handed over: the URL-disk read-ahead draft (work/readahead-draft.patch, .test.mjs; uncommitted, for the disk
  agent); shared compiled code (kwemu AOT agent).
- Lock etiquette: from 09:50 one run per lock hold, FIFO queue (my lock script). 10:21-10:37 an accidental duplicate run held the lock
  (a bash script edited while it ran); stopped when seen.

## 2026-12-02 Does a whole-disk OPFS copy beat the picked file + read cache? Multi-user desktop in Chrome (disk agent)
- Setup: installed Chrome (headed, GPU, Playwright channel chrome), build bi-d19, `cp -c` clone of isa-warm18.img picked through #file, multiuser=1&gpu=1, 4 GiB,
  page load -> console prompt -> Dock+Finder (pgrep in the guest) -> `launchctl asuser 501 open -a TextEdit` -> window (>5% of the screen changed in a screenshot, then
  looked at). Counters from xnu.diskStats(). Script: tests/browser/desktop-disk-bench.mjs. Machine load 3-7 from other agents' work: one run per cell unless noted.
  | | prompt | Dock | TextEdit open -> window | disk read time at prompt / Dock / window | OPFS |
  | A ?cache=0 (run A2) | 54.6 s | 125 s | 311 s | 12.1 / 18.8 / 34.8 s (0.21 ms per read, 163k reads, 2.4 GiB) | 62 MB overlay |
  | B cold cache (B1, Bc) | 49.1, 44.1 | 111, 119 | 227, 301 | 5.9 / 9.0 / 17.1 s | 4.7 GB cache (4.4 GiB: read-ahead fetches ~2x what was read) + 64 MB overlay |
  | B warm (Bw, after Bc) | 44.6 | 144 (load 7 from another agent's Chrome) | n/a: TextEdit was relaunched by state restore after the fast close, window already there | 3.1 / 5.3 / 7.2 s | same 4.7 GB |
  | C ?import=1&raw=1 (C1, the boot that imported) | 74.7 = 29 s import + 45 s boot | 158 | 238 | not counted on this path (sync handle) | 24,587 MiB |
  A1 under load 11: prompt 89, Dock 308, no window in 412 s, disk 21 / 43 / 61 s. B2b (killed B2 before it, cache found empty, unexplained): 64 / 163 / 404, disk 7 / 11 / 19.
- Reading: disk was 22 % of the time to the prompt, 15 % to the Dock and ~7 % of the whole run to the window with ?cache=0; the cache cuts that to 3.1 / 5.3 / 7.2 s warm.
  The import (C) boots like warm B (45 s vs 44.6 s to the prompt) but costs 24.6 GB of OPFS, a 29 s first import, and 5x the cache's space; it is not clearly faster than
  B, so no case for making it mandatory. TextEdit's launch (227-404 s here, same configuration) varies more than all disk effects together: guest CPU, not disk, sets it.
- Limits: one run per cell, load varied 3-11 (window times spread 227-404 inside the same config), the clone sits on a local SSD (HTTP ranges not covered), no CPU profile of the
  Workers was taken (the ~2.5x profiler cost and the time held on the lock), C counts only the importing boot (second boot of the stored disk skipped to give back 24 GB),
  window times from screenshots 2-3 s apart. Not measured: a smaller cap or prefetch of only the used blocks; the bound is the warm disk time left (7 s of ~500).
- Open: the cache was cold again in B2b after B2 was killed mid-run (hung screenshot loop; the bench now has timeouts) - whether a killed tab loses the cache is untested;
  after a clean close (Bc -> Bw, with `sync` only) it survived.

## 2026-12-02 kwemu: why the rebase (up24) measured slower than p0024: exact replays say it is not slower (kwfix agent; EXPERIMENT, nothing deployed, patches/kwemu unchanged)
- Method: the replay harness (kwh_r* exports of the aot branch, without the AOT code) committed onto BOTH trees as one measurement commit: branch `kwfix-p` (= 0024 tip e09dc54 + it, 0bf4115, in clone work/kwemu-jit) and `kwfix-u` (= up24 + it, c47ab3a); build `zig build aot -Doptimize=ReleaseFast`; replays of work/aot/t2/ws.trace (WindowServer, 241 M insns), t1/q9.trace (201 M), t2/l3.trace (an AppKit app, 927 M) in Node 24 (nice 10, REPEAT=2, pass 1 cold / pass 2 warm) and in Chrome 158 headed, one job per lock hold (tools/kwemu-aot/ab/: rep.sh, jobs.sh, chrome1.sh = fair-queue lock, sum.mjs; results chrome-2026-12-02.out). All replays "equal" slice by slice. Fix found in tools/kwemu-aot/replay-chrome.mjs: the route for /jithost.mjs was swallowed by a `//` comment (every Chrome replay failed on an unserved import: run-q9.sh would have too); now also per-job `host` and `jit` options (up24's host has chain off unless asked: {"chain":true}) and the node:fs import is stripped.
- Node, ns per guest instruction, pass 1 / pass 2, two alternating rounds (prod caps: tail on, chain on for up24):
  | trace | p0024 | up24 chain | up24 CHAIN=0 | up24 TAIL=0 |
  | ws | 5.26/4.58, 5.42/4.43 | 5.40/4.56, 5.29/4.39 | 5.54/4.83, 5.34/4.44 | 5.60/4.85, 5.47/4.70 |
  | q9 | 5.34/4.62, 5.41/4.55 | 5.47/4.46, 5.50/4.75 | 5.53/4.61, 5.44/4.62 | |
  | l3 | 5.20/4.67, 5.09/4.74 | 5.25/4.99, 5.34/5.09 | 5.74/5.23, 5.36/4.80 | |
  Interpreter only (NOJIT=1): ws 6.62/6.61 vs 6.84/6.61, l3 6.98/6.60 vs 6.80/6.52: the interpreters are the same. Threshold 2^13 instead of 2^18: both worse (l3 6.2-7.1), still equal; up24 compiles fewer blocks (l3 328 vs 421 per pass at 2^18) as chaining joins them.
  So in Node up24 is within about +-3 % of p0024 on WindowServer and q9, 0-7 % slower on the AppKit trace (chain on is 5-10 % better than chain off there).
- Chrome 158 headed, same replays (ns per instruction, pass 1 / pass 2; machine load 1-7 from other agents, shown in the .out):
  | trace | p0024 | rebased (up24, chain+tail+FMA) |
  | ws | 3.03/2.72, 2.98/2.71, 3.10/2.73 | 3.01/2.75, 3.02/2.77 |
  | q9 | 3.20/2.93, 3.70/3.11 (load 3-6), 3.12/2.83, 3.07/2.79 (load 1.2) | 4.01/3.01, 4.07/3.04 (load 3-6), 3.11/2.81, 3.12/2.82 (load 1.2) |
  | l3 | 3.12/2.89, 3.31/2.87 | 3.18/2.87, 3.41/3.00 |
  Quiet machine: identical (q9 3.07-3.12 vs 3.11-3.12). Loaded: rebased pass 1 (cold: includes V8 compile of bigger chained modules, 1.8 vs 1.6 MB for q9) is 0-10 % slower, pass 2 equal to +4 %. Chrome is about 1.7x faster than Node 24 per instruction here.
- Cause: none found in the code. At threshold 2^18 a launch is dominated by the interpreter (same in both: 6.6 ns) and cold code; the JIT'd share runs at the same speed in both kernels, so upstream's 10-20 % does not show on these traces, and our dropped inline FP/NEON (0013-0015) is not visible in them (no gap to close, so nothing was ported). The Chrome desktop pairs differ more between two runs of the SAME kernel (p0024 702 s vs 318 s for TextEdit) than between kernels; the Node 67.3 G vs 49.7 G was a load difference. What may remain is cold-compile cost under CPU contention (pass 1 under load above), not measurable without desktop boots at equal load.
- Not done: step 4 (new series into patches/kwemu, setup.sh pin, gates): the rebased kernel is not faster, so patches/kwemu and scripts/setup.sh are unchanged. up24 unchanged; the harness commits are on kwfix-p/kwfix-u only. Clean-up: worktrees work/kwfix/* removed (the commits stay in work/kwemu-jit).
## 2026-12-02 smp-merge: smp merged into main's line, ?cpus=N opt-in, attribution of the 4-CPU app times in Chrome (SMP-merge agent)
- Branch `smp-merge` (worktree work/smp-merge) = main e598bbd + merge of smp 188ca0c. Conflicts: host/kernel.mjs (snapshot request awaits GPU capture AND several-CPU enter),
  port/osfmk-wasm/wasm_user.c (shootdown for all CPUs, then main's kw_flush_tlb_range_pgd behind XNU_WASM_KW_PGD_FLUSH, off), boot-iter.sh (exports of both),
  web/lazydisk.mjs (main's seals + smp's disk request timing), web/main.mjs (resume and cpus both in the boot message), web/serve.mjs, web/worker.mjs.
  Read cache: main's web/diskcache.mjs/opfsCache is the only one (smp's port was the same file; identical to main's after the merge, nothing to drop).
  Snapshot's adapter facts moved from worker.mjs into web/gpu-host.mjs (watchLoss) since smp moved the GPU start there.
- Page: no URL param = main as before (bi-d19 1 CPU; the plan() code path is unchanged). `?cpus=N` (N >= 1) now picks the kernel itself: build/shared/xnu.wasm and kwemu.wasm
  (web/compat.mjs plan(); the other CPUs' xnu-cpu/kwemu-cpu next to them), served from `--smp-build DIR` / XNU_SMP_BUILD (default work/bi-smp, which holds
  shared/ copied from work/spd-obj/smpc24: SMP kernel d6b3199 + kwemu p0024, built before the merge; the merged tree's kernel C differs only in a flag-guarded line, not rebuilt).
  `?kernel=`/`?kwemu=` still override. serve.mjs finds build, m2w and vendor in the main checkout when run from a worktree under work/.
  Snapshots with ?cpus=N: refused with a message (capture() already did); ?resume=1 with ?cpus=N says not resumed and boots normally.
- Gates: Node 24: tests/diskcache.test.mjs ok; tests/smp/*.test.mjs 19/19; tests/snapshot format+memory 17/17 (the 18th line was my wrong directory argument);
  tests/snapshot/boot.test.mjs on work/bi-d19 + macos-cli.img: all passed (3 cycles, resumes, fsck). 4-CPU single-user write/verify (6 parallel dd+md5 writers, halt, second boot
  verifies; 2 pairs): all 12 files ok both times, no panic/rpc error; perl-fork race script on 4 CPUs x2: clean. Chrome (headed, local preview :8095): default page single-user
  picked file, snapshot save 3.3 s + resume 1.1 s (tests/browser/snapshot-chrome.mjs single), the shell variable/file before the save back, the one after gone; default multi-user to Dock
  148 s (as bi-d19: 146); `?cpus=4` multi-user to Dock 109 s (untimed, nice 15).
- Attribution, Chrome, 4 CPUs, picked isa-warm18 clone, 4 GiB GPU multi-user, tests/browser/chrome-desk.mjs --apps --shutdown, each run alone under the timing lock, load 3.4-6.6.
  Fresh profile for a and b; c = b's profile, second boot. TextEdit window seconds after `open -a` (5 s screenshots, hits checked by eye on 2 of them), first / second launch; Dock after the pick:
  | run | config | Dock | TextEdit 1st / 2nd |
  |---|---|---|---|
  | a1 | fresh, ?cache=0 | 129 s | 25 / 20 |
  | b1 | fresh, cache on, cold | 161 s | 45 / 25 |
  | c1 | b1's profile, warm cache | 196 s | 20 / 10 |
  | a2 | fresh, ?cache=0 | 211 s | 30 / 20 |
  | b2 | fresh, cache on, cold | 228 s | 35 / 15 |
  | c2 | b2's profile, warm cache | 154 s | 15 / 10 |
  Reading: the 20-35 s first launch does not need the read cache or a warm profile: a fresh profile with the cache off opens TextEdit in 25-30 s, the second launch in 20 s. The cache (warm)
  gives 15-20 / 10 s: 5-10 s on the first launch, 10 s on the second, and the cold cache costs nothing measurable (35-45 s, within the 25-30 s spread of a). The Dock time varies 109-228 s with
  load and is not moved by the cache either way. So the SMP gain is the CPUs (1 CPU bi-d19: 235 / 235 s), the HOLD lock counters were not the cause; the cache is a smaller extra. 2 runs per cell,
  1 s-level resolution is 5 s, load differs per run: differences under ~10 s are not shown.
- Snapshots with several CPUs: not possible today; what it takes is in docs/smp-log.md (stop-the-world IPI, per-CPU Asyncify/sysreg/JIT state, GPU Worker save, N-CPU stamp, tests).

## 2026-12-02 18:35 AOT replay in Chrome (lead; experiment)
headed Chrome 158, load ~2, tools/kwemu-aot/replay-chrome.mjs (run-q9.sh, after f8506c4's jithost fix), ns/insn cold | warm:
| trace | JIT | AOT, recording 99 % | AOT, run-time snapshot |
| q9 201 M | 3.17 / 2.88 | 2.57 / 1.71 | 2.81 / 1.72 |
| WindowServer 241 M | 3.06 / 2.76 | 3.36 / 1.93 | 4.45 / 2.79 |
| AppKit app l3 927 M | 3.48 / 2.99 | 2.13 / 1.17 | 2.30 / 1.32 |
Interpreter 4.36. Warm AOT 1.4-2.6x the block JIT in Chrome; cold WindowServer loses (module build/validate). Raw: tools/kwemu-aot/ab/aot-chrome-2026-12-02.out.

## 2026-12-02 site prep: the several-CPU kernel on the production site, default CPUs by cores (site-prep agent; NOT deployed)
- Kernels rebuilt from `git archive` of 50b62f9 (work/site-build/HEAD; port/, patches/, tools/, host/ unchanged to the commit below): work/site-bi (+ -kva4, xnu32) by the d19.sh recipe with kwemu patches 0001-0024
  (clone of unkernel c4a2fb0, `zig build -Doptimize=ReleaseFast -Dkwemu-mib=32`, 4d930c27); work/site-smp by tools/smp/build.sh's recipe (XNU_SMP=1 XNU_SHARED_MIB=8192, `-Dkwemu-atomics -Dkwemu-mib=16`, XNU 6023558 +
  patches/xnu-smp/0001 = work/xnu-smp e33c1b2; the kwemu object 6b1c74d9 is byte-identical to spd-obj/c24a's). site-bi xnu.wasm is 190 bytes larger than bi-d19's, site-smp xnu.wasm 189 larger than bi-smp's. Builds take ~2 min each here.
- build-site.sh: ships build/shared/{xnu,xnu-cpu,kwemu,kwemu-cpu}.wasm with license sections (xnu*.wasm 28.3 and 25.8 MiB, so split; deploy/functions/build/shared/[name].js re-exports the build one, which now reads the
  manifest from the request's directory), host/smp/, and every browser module of web/ (diskcache, snapshot, gpu-host, gpu-worker were not copied before: the old list was explicit). Defaults XNU_BUILD=work/site-bi, XNU_SMP_BUILD=work/site-smp.
  Fixed: guest/od-nullsafe-lock.dylib carried the output path (home dir) as install name: the home-path check refused every build under ~; now -install_name @rpath/....
- Page: web/compat.mjs defaultCpus(): only a desktop boot (?gpu=1) without ?snapshot/?resume/?kernel, on memory64 + isolated + SAB, takes 4 CPUs at >= 8 cores, 2 at >= 4, else 1; ?cpus=1 now means the one-CPU kernel
  (was: the SMP kernel on 1 CPU); ?cpus=N (N>=2) the SMP kernel. plan().cpus is what the Worker gets. Pages' headers (COOP/COEP) give crossOriginIsolated = true and SAB in Chrome (seen in the run).
- Chrome (installed, headed, GPU), preview of deploy/site on :8095, cp -c clone of isa-warm18, picked file, host load 8-12 from other agents (so times are slower than the 4-CPU table above):
  (a) default page (chrome-desk.mjs, plan smp cpus 4, isolated): prompt 141 s, Dock 254 s, TextEdit window seen (screenshot looked at) 40 s after open, 2nd launch ok; analyticsd crash lines only.
  (b) ?cpus=1 (snapshot-chrome.mjs desk --q cpus=1): plan w64 cpus 0; Dock 149 s, TextEdit 802 s (load 10), save 84 s (800 MB), resume 17.2 s, saved desktop on screen 18.8 s; TextEdit after the resume: no window in 400 s (open did not return; load 9, one CPU, not investigated).
- Harness: chrome-desk.mjs records the plan; snapshot-chrome.mjs takes --q and records the plan.

## 2026-12-02 AOT agent: 0025-aot.patch, persistent cache by shared-cache UUID, several CPUs (STATE: Chrome numbers NOT measured)
- patches/kwemu/0025-aot.patch (on 0001-0024, applies; aot default ON in kwemu-jit.o, inert without kw_aot_area). New in it vs aot-0024.patch: shared-memory import variant
  (cap_shared: shared env.memory, atomic irq poll), kw_aot_peek, no registry-less block-decode recording, harness exports guarded when aot is off, a64-test allows kw_host_aot* imports.
  GATES NOT COMPLETE: unit tests (zig build test, Node 24, ReleaseFast): all wasm unit steps passed in the first full run (203/214, 11 skipped) before the last small edits;
  a64-test.mjs failed on (1) pactest.elf missing (as before) and (2) the imports check, fixed in the patch. The final-source full rerun, the atomics config, test/smp 4 CPUs, the 32 k block fuzz,
  were NOT rerun: runs were killed by the lead after two kwemu-unit-wasm.mjs processes reached 17-20 GB at 0 % CPU (swap 41 GB, disk 0.6 GB). A single run alone stays ~1 GB RSS (max-old-space 3 GB):
  the blow-up was two concurrent runs under load 15 plus the machine's disk/swap pressure, not a measured leak. Run one at a time.
- Persistent cache design (host/aot.mjs, aot-worker.mjs, aot-spec.mjs, aot-store.mjs; tests/aot/*.test.mjs): modules are NOT cacheable (they embed guest VAs; the cache slide is drawn by read_random
  at each boot, vm_unix.c). What is kept is the spec (entries + runs of words, host/aot-spec.mjs), part inside the shared region, as offsets from the cache start, gzip, one file per cache UUID
  (OPFS dir xnu-aot; Node XNU_AOT_DIR). The host finds slide and UUID by reading the dyld header (kw_aot_peek, 1-2 ms), the Worker moves the kept spec to this boot's addresses, merges with
  the CPUs' snapshots and translates at once; kwemu still validates every function against the guest's words. Cap XNU_AOT_CACHE_MIB (8, gzip); code per module XNU_AOT_MAX_WORDS (400 k words);
  descriptor must fit the registry (a 533 k-word module overflowed it and crashed kw_aot_register: now checked, the CPUs raise their threshold). Cache size seen: 0.85 MB gzip for 360 k words (7.7 k entries).
- Node (multi-user isa-warm18, heat loop): cold boot module 1 after 8 s with 3.7 k functions, grew to 13 k over 9 modules; second boot, different slide (0x5968000 vs earlier): kept spec read in 60 ms,
  module 1 = 12.5 k functions installed 8 s after boot. Several CPUs: one Worker, one MessageChannel per CPU (port to the others through the pool's Worker object; BroadcastChannel cannot carry a
  WebAssembly.Module, tested in Chrome), each CPU registers the module; CPUs 1.. now use the yielding fiber loop when aot is on (messages need their event loop; lock dropped around the yield). NOT run on
  2+ CPUs yet, not in Chrome. Registry memory grows past the DRAM end (memory is DRAM-sized, max 8 GiB), should be fine.
- ?aot=1 (web/main.mjs sets XNU_AOT); default OFF. chrome-run.sh/lock2.sh in work/aot are ready. No Chrome TextEdit table: no run was made (lock queue, then the resource incident). Default stays off.
- Pre-warm idea: the key (cache UUID + offsets + words) allows it: a Worker could read the user's dyld cache, translate a shipped list of hot entry OFFSETS (no Apple bytes) and write the same spec file; the words
  come from the user's own disk. Needs the image bytes visible to a Worker before boot and a hot list built from specs of our runs (offsets only). Not built, not measured.

## 2026-12-03 display tearing/garbage hunt (detector, no fix needed)
Owner's photo showed a harness Chrome window (console pane with typed base64 echo lines), so the "garbage" is most likely that console text. Added XNU_GPU_DETECT=1 (host/gpu.mjs, off by default): at show(), counts presents whose scanout texture needed a CPU upload (detCpuSyncs) and whether guest memory changed during that upload (detCpuTorn); read with xnu.gpuStats(). Real headed Chrome, ?gpu=1&multiuser=1&cache=0, no harness screenshots, TextEdit open/close x3, mouse moves: 1 CPU 781 presents, 4 CPUs 852 presents, detCpuSyncs 0 and detCpuTorn 0 in both (every shown frame is GPU-drawn; copy is queued in order behind the batches, so no CPU-vs-GPU race). With a Playwright screenshot every 2.5 s (1 CPU): 18 screenshots, none blank or scrambled (identical mean/stddev), 786 presents, 0 torn.

- 2026-12-03 Objective-C shared-cache preoptimizations: in use in the guest, same as the host (Node, bi-d19 1 CPU, single-user, isa-warm18 clone;
  no code or make-disk change). The finding "TextEdit 55 % in getMethodNoSuper_nolock" is not a disabled-optimization problem.
  - OBJC_PRINT_PREOPTIMIZATION=YES on /usr/bin/plutil in the guest: "is ENABLED (version 16)", "using dyld selector opt", "honoring preoptimized
    header info ... (preoptimized)" for all 207 images, "honoring preoptimized selectors" per image. Libobjc's own early processes: 0 selector
    references not pre-optimized, 62/62 method lists pre-sorted, 84/84 classes pre-registered. The host prints the same set (13794/13799 method
    lists, 9616/9616 classes, 0 selectors) and the same "IGNORING preoptimized categories" lines (206 on the host: normal for the initial
    category attach, not a fault of ours). No "is DISABLED" line, no "IGNORING preoptimized selectors". So no root/UUID/slide/version problem:
    dyld hands libobjc a valid objc_opt table.
  - A/B in guest instructions (boot-arg wasm_prof=1, P records, differences of the cumulative counter): plutil -p SystemVersion.plist
    25.77 M; with OBJC_DISABLE_PREOPTIMIZATION=YES 73.1 M (2.8x); with OBJC_DISABLE_PREOPTIMIZED_CACHES=YES 25.77 M (no change).
    tests/darwin/probes/objcheavy.m (class-list walk of NS* classes, collections, JSON, dates; arm64 build, relabel-arm64e.py + ad-hoc
    codesign for the guest): guest 89.5 M, 89.9 M with preopt caches off, 137.0 M with all preoptimization off (+53 %). Host (time -l,
    instructions retired, arm64): 119 M, 119 M with preopt caches off. So the host shows no preopt-cache effect on these probes either: they cannot
    tell whether the per-class preoptimized caches are used (those need the real app's hot (class, selector) pairs). Both sides agree on every
    check I could make.
  - Conclusion: the 55 % is the cold first-run cost of AppKit's launch (each first message of a (class, selector) pair misses the empty cache and
    walks method lists, in the guest as on a Mac), seen as a share of TextEdit's own instructions. No structural fix to propose in make-disk,
    kernel or host. Not measured: TextEdit's getMethodNoSuper_nolock share natively (would need a sampling profile of a host launch).
  - Boot note: the tools need Node 24 (/opt/homebrew/Cellar/node@24/...); the default node here is 22 and fails with a wasm table-limits error.

## 2026-12-03 Snapshots with several CPUs: Node works on 2 and 4 CPUs, page code written but not yet run in Chrome (snapshot agent; EXPERIMENT, nothing deployed)
- Design as built (kernel port + host; the SMP kernel had to be rebuilt, work/bi-smps via boot-iter.sh XNU_SMP=1, 37 s): `xnu_smp_area.snap_req` (offset 252) is set by the host; the kernel
  looks at it where a CPU would run user code (top of xnu_wasm_user_loop) or idle (Idle_context) and calls `xnu_wasm_snap_park()`: the thread is suspended into its own fiber by a
  "switch" to itself (Asyncify saves the whole stack, so idle and user-mode CPUs need no special state). The host (host/smp/smp.mjs): requestStop() sets the word and sends every CPU
  an IPI; a further CPU's fiber loop sees its switch, drops the kernel lock, writes {fiber, sysregs} into its slot of shared.snap and waits; CPU 0 at its own switch drops the lock,
  serves host calls (RPC) until all are parked (retries after 100 ms steps if one cannot park: it may wait for an answer from CPU 0), takes the lock back and captures; resumeWorld() lets them go.
  File: meta.smp = { ncpus, cpus: [null, {to, sysregs}, ...] }; memory is the one shared memory (cost does not grow with CPUs). Stamp: cpus + hashes of xnu-cpu/kwemu-cpu (Node run.mjs, web/snapshot.mjs).
  Resume: CPU 0 restore() stages the slots, boot() starts the Workers, each takes its slot (xnu_smp_attach, kwemu stack, kw_host_reset, sysregs.load with CPU 0's clock offset, lock, enter its fiber).
  Only CPU 0's JIT modules are kept; CPUs 1.. recompile (kw_host_reset). Page: GPU state goes by message to/from the GPU Worker (web/gpu-worker.mjs gpuIdle/gpuSave/gpuTexture/gpuLoad).
- Bug found by the Node test: host.idle_timeout's all-idle clock jump compared the deadlines (counter's terms) with the raw clock; after a resume the two differ by the old run's length, so a resumed
  2-CPU machine ran a `sleep 0.05` loop 17x slower. Now uses sysregs.counter(). (Also found: XNU_SNAPSHOT_CHECK needs capture(.., unstarted).)
- Gates, Node 24, work/bi-smps: tests/snapshot/boot.test.mjs --cpus 2 --cycles 2: all passed (33 checks; shell variable, file before present / after absent, clocks, timers, random numbers,
  refusal of another CPU count, cycles, fsck clean). --cpus 4 --cycles 2: all passed (33). Commit 0cdaa23.
- Not run yet: boot.test --cpus 4 --mu (the reference alone hit XNU_TIMEOUT 1800 s on a machine at load 10 / 14-20 GB swap, other agents' jobs: no result, not a failure of the code), the 1-CPU boot.test regression
  (work/bi-d19), tests/snapshot/smp.test.mjs (new: save with busy jobs), and everything in Chrome (page edits uncommitted). No timing numbers yet.

## 2026-12-03 WindowServer levers (partial updates, own CPU): static findings only, nothing built or measured (wslever agent)
- Blocked at the start: `vm.swapusage` used 9.8 GB, then 13.7 -> 21 GB in 3 minutes (not my processes; a Chrome renderer and a kwemu-unit-wasm node were the largest), `df` free 29 -> 17 GiB; timing lock held by "lead" with ceiling and launchprof queued before me. Per the guard (swap < 8 GB, disk > 15 GiB) no build or boot was started.
- Lever 1, read from the shared cache (26.6.2 25G83, `strings` only, no lldb yet): CoreAnimation has dirty-region rendering ON by default (env `CA_DISABLE_DIRTY_REGIONS`, `CA_COLOR_NON_DIRTY_FLUSH`, `CA_COLOR_ACTIVE_REGIONS` exist as debug switches). The IOMFB side has NO partial-swap or dirty-rect property or selector by name: only IOMFBSupportsGPLite/HeadOfLineSwaps/ICC/LFC/Rotation, IOMFBRGBSupportsCursorOnSCLregionKey, kern_SwapSetLayer/SetBlit(surface, src CGRect, dst CGRect). So partial updates, if CA does them, are in what WindowServer *renders* (scissor / load action of the Metal pass into the swap's IOSurface), not something the display advertises; our SwapEnd (+0x9c surface, +0xac/+0x10c rects) already receives src/dst rects of layer 0 but ignores them. First measurement to make: in host/gpu.mjs, per presented surface, the area of render passes' scissor (rs.scissor) and loadAction (Load vs Clear) per frame; if the passes are full-surface with Clear, CA has dirty regions off for this display (look for the check that disables them, e.g. surfaces not kept across frames: the swap chain's buffer-age).
- Lever 2: scheduler is stock XNU (sched_clutch, work/xnu-smp + patches/xnu-smp/0001); no processor-selection code exists in port/. Plan: a patch to `choose_processor` / thread_select bound-processor path behind boot-arg wasm_ws_cpu=N, binding threads of the task named WindowServer (proc p_comm) with thread_bind() at thread creation and making CPU N refuse unbound threads. Not written.

## 2026-12-03 07:35 Live site checked in Chrome after the deploy (lead; production)
Deployed ee068a7's deploy/site (owner ran `wrangler pages deploy`, fc1c0acf.xnu-wasm.pages.dev). COOP/COEP present, build/shared/* and host/smp/* served.
tests/browser/chrome-desk.mjs against https://xnu-wasm.lucasgelfond.online/, picked `cp -c` clone of isa-warm18.img, no URL params, --apps:
page chose build smp, 4 CPUs (10 cores), crossOriginIsolated. Prompt 65.2 s, Dock 137.4 s, /bin/date 0.3 s, TextEdit window 35-40 s after
`open` (first launch), 15 s (second; screenshots by eye). Load 7-9 from other agents' jobs; one run. Crashes: analyticsd only.

## 2026-12-03 kwemu ceiling: how close to native, what the gap is made of (ceiling agent; EXPERIMENT, nothing deployed, patches/kwemu unchanged)
- Full write-up docs/kwemu-ceiling.md. Code: clone work/ceiling/kw branch `ceiling` (d5e45dd), patch tools/kwemu-aot/ceiling-study.patch, scripts + raw in tools/kwemu-aot/ceiling/ and tools/kwemu-aot/ab/ceiling-chrome-2026-12-03*.out.
- Warm AOT in Chrome 158 (headed, lock, load 8-9): q9 1.63, ws 1.70, l3 1.15 ns/insn; native 0.04. ~16 wasm ops per guest insn (28.8 static incl. cold exits), 25-30 arm64 insns at IPC 3.7-4.3 (Node 24's V8 emits 2x as many: 53).
  Ops by cause: memory translation 40 %, CPU-struct registers 13 %, calls/entries/guards/indirect 12 %, ALU 11 %, cond branches 9 %, budget 6 %, flags 4 %. Mix: loads 18-20 %, stores 6.5-8.4 %, indirect 2.5-3.6 %, flag setters 11-12 %, B.cond 12-13 %.
- Bounds in Chrome (warm ns, q9 / ws / l3): memory translation free (flat identity map, prefix of q9) -3 %, and +5 % worse next to the other fixes (IPC falls: 4 GiB window misses the host TLB); correct direct window +10 / +10 / +22 % (slower);
  mem32 +4 / 0 / -3 %; group off 0; lazy flags -0.6 / -4 / -4 %; no callee guard -4 / -5 / -11 %; all exact-safe knobs -10 / -16 / -23 %.
- Built, exact (replays equal): validation epoch (aot.zig validate + kwemu code_epoch: revalidation after an address-space switch compares host pages and an epoch, not every word; 91 % of validations skip): -6 / -5 / -14 %. Needs a pmap hook (bump code_epoch on pmap_remove of exec pages) before it can ship.
- Verdict: direct-mapped guest memory is not the big fix (ceiling 3-5 %, the correct form loses); the gap is spread over the shape of the translated code. Realistic floor 0.65-1.0 ns (16-25x native); 5-10x is not reachable in wasm. Build order in the doc: epoch, guard drop, lazy flags/fusion, register params, budget per loop + inline caches, superblocks.
- Blocked/noted: a stale queue entry (launchprof) and long holds delayed the Chrome runs ~1 h; Node timing under load 6-11 was unusable, so Node was used for deterministic counts (instructions retired) only. The replay's `lax` mode (same instructions, no per-slice equality) exists for non-exact variants; flat placement is exact only up to the first aliased page.

## 2026-12-03 Fast software MMU: literature and practice survey (research agent; research and writing only, nothing built)
- docs/fast-softmmu-research.md: QEMU softmmu (fast path, dynamic resize 2.77x to 1.80x overhead, victim), IBM sTLB reports (38.4 % of time in translation), ESPT/HSPT, Captive, v86, wasm bounds checks (mem32 guards vs memory64 explicit), memory-control proposals, user-mode identity mapping (Rosetta/FEX/Box64), SASOS (Mungi, uFork). Several PDFs would not extract; numbers from them are not claimed.
- Verdict single-address-space / constant offset: rejected. fork without exec (no pointer tags to relocate), no presence/protection/COW from pure arithmetic, VA reservations far larger than the wasm memory; best case is the 3-5 % oracle the ceiling study already measured.
- Ranked experiments (all bounded by ~3-5 %): shrink the TLB hit sequence + 16 KiB tag granule (1-3 %), size/granule/assoc sweep from counters (0-2 %), per-function stack translation cache with epoch (1-3 %), compact frame placement for the host dTLB (0-5 %, unmeasured), kernel physmap path. The ceiling build order (epoch, guard, lazy flags, register params) is worth more.

## 2026-12-03 TextEdit launch lever A/B in Chrome, 4 CPUs (launch-profile agent): the knobs do not separate from noise
- Setup: headed Chrome, picked `cp -c` clone of isa-warm18.img, `?multiuser=1&gpu=1&cpus=4&cache=0`, 4 GiB, kernel work/bi-smps (work/bi-smp has no
  wasm_vsync_hz: grep of its xnu.wasm), Safari/TextEdit killed after Dock (the image reopens Safari at login), 60 s settle, `open -a TextEdit`
  -> window seen (white-pixel jump, 1.2 s polls), quit, open again. tests/browser/vsync-launch-bench.mjs (now has cpus/cache/kill/hidden). One run per
  lock hold, load at start 3.6-4.0 (all <4), swap 3-4.6 GB; load during runs 7-10 (other agents' boots on the same machine).
  | arm | Dock s | TextEdit launch 1 s | launch 2 s |
  | A1 60 Hz | 144 | 31.5 | 13.1 |
  | A2 60 Hz | 102 | 20.0 | 10.1 |
  | B1 / B2 30 Hz | 113 / 114 | 22.8 / 23.2 | 13.0 / 13.4 |
  | C1 / C2 15 Hz | 112 / 119 | 23.0 / 18.4 | 11.7 / 11.5 |
  | D1 reduce motion+transparency | 215 | 33.2 | 13.2 |
  | D2 | no Dock (bench error: waitForFunction timeout at 120 s, in the prefs step, prompt 76 s) | | |
  Verdict: the two 60 Hz runs differ (20 vs 31.5 s, Dock 102 vs 144) by as much as any rate effect; 30 and 15 Hz sit inside that range, second launches
  10-13 s for all arms. No default change supported. 15 Hz C2 (18.4) is the best single number, one run. Other 4-CPU runs happened on a busy host.
- Prefs: they WERE written (root `defaults read` in D1 showed reduceMotion = 1, reduceTransparency = 1 in /Users/xnu/Library/Preferences/com.apple.universalaccess.plist);
  the readback line was empty because the guest has no `sudo` ("bash: sudo: command not found"). Fixed in the bench (launchctl asuser 501 defaults read). Whether AppKit/WindowServer honor
  universalaccess reduceMotion in this guest (vs com.apple.Accessibility keys) was not checked against a screenshot; D1 is therefore "written, effect unverified".
  D1's slow Dock (215 s) is not explained by the prefs.
- Hidden-app: not measured. osascript cannot run in the guest ("osascript: can't open default scripting component"), so TextEdit stayed visible (A2 hidden.png white 0.61).
  The bench now tries Cmd-H through the page's keyboard path (untested). The TextEdit second launch (10-13 s with the app freshly quit) is the nearest number; a running-but-hidden app was not timed.
- Also seen: analyticsd crashes 3x in every run (crash: pid .. (analyticsd)); ~220-320k disk reads per run (50-80 s of host read time in each).
- Not done: per-process/symbol profile at 4 CPUs (a 4-CPU wasm_prof boot crashed the page after the prompt, "Target crashed", 12-02 night; the 1-CPU run hung with no usable dump, Safari reopened by the image);
  idle/lock share; floor estimate. The 12-02 Node profile entry above remains the breakdown (WindowServer 62-74 %).

## 2026-12-03 WindowServer levers measured: partial updates already work; wasm_ws_cpu=3 gives a small gain inside the noise (wslever agent)
- Lever 1 (Node, bi-d18, 1 CPU, fresh desktop, TextEdit open, caret blinking; host/gpu.mjs XNU_GPU_REGION=1|2 logs passes, clears, scissor area per presented frame, per-draw viewport/scissor/vertex count at 2; work/ws1/run.sh, needs XNU_FB set or the display path returns before counting):
  CoreAnimation already renders only the damaged region. Caret window, 12521 frames: 1 pass, 6-8 draws, scissor 83,155 2x14 px (0.0 % of the screen) on all draws of 4220 frames; the other 8279 have one 12-vertex indexed draw with the scissor left at the full screen (counted as 100 %; its geometry is probably small). The idle desktop before TextEdit (8311 frames) really was full-screen, 3-4 passes of 6-11 draws (not identified; not the caret). Shared cache: no IOMFB partial-swap / dirty-rect key (IOMFBSupportsGPLite/HeadOfLineSwaps/ICC/LFC/Rotation only); CA has CA_DISABLE_DIRTY_REGIONS (on by default). So nothing for the display to advertise; the per-frame cost is CA's CPU work, the frame rate is the lever (wasm_vsync_hz). No display change made.
- Lever 2: patches/xnu-smp/0002 (work/xnu-ws1 clone of work/xnu-smp): boot-arg wasm_ws_cpu=N derecommends CPU N (sched_update_recommended_cores_locked: only bound threads run there) and thread_setrun binds threads of the process named WindowServer to it; off by default. Kernel work/bi-ws1-smp (build: work/ws1/build.sh; needs the tree work/ws1-tree = cp -Rc work/smp-tree + rsync of port/ tools/ patches/ host/ + xnu symlink -> work/xnu-ws1 + sched_prim.c in port/smp-rebuild.txt, deleted after use; the kwemu object's name must end in -jit.o or kwemu gets a 32-bit table and the JIT core fails to compile). Node 4 CPUs: kernel logs "WindowServer thread bound to cpu 3", desktop reaches the Dock. Not shown: that WindowServer runs only on CPU 3 (smpstat's user column reads 0 on this build).
- Chrome 158, headed, local preview (--smp-build work/bi-ws1-smp), ?cpus=4 gpu=1 multiuser cache=0, 4 GiB, isa-warm18 clone picked as file, one boot per run, each under work/.timing-lock, settle 60 s after Dock, window = near-white jump (tests/browser/ws-lever-bench.mjs). Seconds:
  | run | host load at start | prompt | Dock | TextEdit window 1 | window 2 |
  |---|---|---|---|---|---|
  | A1 base | 7.2 | 52 | 106 | 22.6 | 15.7 |
  | B1 wasm_ws_cpu=3 | 4.1 | 49 | 77 | 18.4 | 11.5 |
  | A2 base | 6.8 | 70 | 163 | 28.7 | 18.3 |
  | B2 wasm_ws_cpu=3 | 5.5 | 66 | 141 | 25.4 | 19.7 |
  Means A / B: window 1 25.7 / 21.9, window 2 17.0 / 15.6, Dock 135 / 109. B is better in 3 of 4 pairs, but the spread inside an arm (6 s) is as large as the gap and the load differed: not shown. Not measured: wasm_vsync_hz arms, both together, WindowServer instruction share. Recommended default: wasm_ws_cpu off until a longer series (4+ runs per arm, equal load) shows it.
- Full-screen scissor draws (sc 0,0,1024,768) in the r4 trace, 55373 of them, by shape: 34027 one indexed quad (6 indices), 15347 two indexed quads (12), 3864 + 1294 non-indexed 6 / 12 vertices, 662 + 106 of 18, the rest larger. They are quads drawn with the scissor left at the full screen, not geometry-wide redraws; which layer each is, is not in the trace (pipeline names are not logged). Host load averages (1 / 5 / 15 min) at the starts: A1 7.24 8.82 8.31, B1 4.07 3.96 4.47, A2 6.75 6.91 6.09, B2 5.52 4.25 4.27. Own-CPU stays off by default.

## 2026-12-03 AOT agent: 0025 gates green, the leak, 4-CPU AOT in Node, Chrome A/B (AOT stays opt-in, ?aot=1)
- Commits: 8c802ea (host wiring: createAot gets smp, CPUs 1+ yield for module messages, ?aot=1 -> XNU_AOT; only those hunks, the snapshot agent's hunks left in the tree), 728be5b (0025 patch: unit-test host fix + gate results in its header), plus host/aot.mjs (failure message of the area grow).
- The unit-test blow-up (20+ GB, three times): NOT 0025's kernel code. test/kwemu-jit-host.mjs's kw_host_aot grew the AOT table at every install and kept every instance (the block fuzz installs ~2600 times at ~1 MB each). p0024 has no AOT installs (a64 unit 360 MB, 15 s). Fix: option aotRecycle (set by kwemu-unit-wasm.mjs): each install starts at the table's start and drops the previous entries. Unit process now peaks 0.63 GB. ps rss did not show it (compressed pages): use `top -stats mem` for watchdogs.
- Gates on the final source (patches 0001-0025 on unkernel c4a2fb0, ReleaseFast, Node 24, -j1, one at a time): zig build test 56/56 steps, 203/214 tests (a64 unit 148 + nosimd 148, a64-test.mjs all guests with pactest.elf built as setup.sh does, no-splat 0); AOT block fuzz 32463 programs 804635 functions 0 bugs; same with -Dkwemu-atomics: 56/56; test/smp 4 CPUs (atomics, mib16): all pass + migrate at default, liftoff, turbofan (smc_ivau/ctrl/storm, remap_code, simd_rev included).
- 4-CPU AOT path in Node (never run before): FOUND a blocker. The shared kernel's memory is already at its maximum (8192 MiB = the kernel's VA top) at boot, so `mem.grow` for the registry fails ("Maximum memory size exceeded") and AOT turned itself off on every CPU. Fix used for the test kernel: raise the declared maximum of xnu.wasm, xnu-cpu.wasm, kwemu.wasm, kwemu-cpu.wasm to 9728 MiB (same byte length; the memory is virtual until grown) (/private/tmp tools/bumpmax; work/bi-aot4f). Then 4 CPUs: registries of 128 MiB each at 0x200000000.., modules arrive on every CPU, a multi-user boot to sd-end in Node, exit 0, cache 0.2-0.4 MB gzip. The production shared kernel needs the larger maximum from its link (tools/xnu-link/shared_memory.mjs --max-mib, tools/smp/build.sh XNU_SHARED_MIB) before AOT can be on by default for 2+ CPUs.
- Chrome A/B (headed Chrome 158, picked file, multiuser, ?cache=0, 4 GiB, isa-warm18, load < 1.5 at each start by quiet checks, 2 runs per arm, work/aot/ab2.sh ab3.sh, runs/c*/; note lock2.sh used to overwrite the query variable Q: fixed (QF), first runs discarded). Seconds from the file pick; te = TextEdit window seen in a screenshot (5 s grain, windows listed first/second launch):
  1 CPU   off   : prompt 57.6/56.2  Dock 139/140.6  TextEdit 1st none(not seen)/295, 2nd 170/265
  1 CPU   cold  : prompt 52.6/59.2  Dock 108.4/113.4  TextEdit 1st 95/155, 2nd 20/50
  1 CPU   warm  : prompt 56.1/62.7  Dock 97.3/151.6  TextEdit 1st 190/210, 2nd 70/135
  4 CPUs  off   : prompt 108.3/114.3  Dock 201.1/217.7  TextEdit 1st 25/25, 2nd 15/20
  4 CPUs  cold  : prompt 119.3/127.3  Dock 225.7/224.2  TextEdit 1st 25/25, 2nd 30/35
  4 CPUs  warm  : prompt 171.4/129.8  Dock 253.8/224.7  TextEdit 1st 40/30, 2nd 30/30
  Reading: 1 CPU, AOT cold is 20 % faster to the Dock (108/113 vs 139/141) and the TextEdit windows come earlier in 3 of 4 pairs, but the arms are noisy (off 1st 295 vs none, warm Dock 97 vs 152; several pairs differ > 15 %, a third run of each was not made: the machine was needed). Warm did not beat cold (the kept spec only changes what the first module has). 4 CPUs: AOT does NOT win (Dock 226/224 vs 201/218, prompt +10 %, TextEdit equal); the extra Worker + 4 module installs cost more than they return at this length. AOT cache in OPFS xnu-aot: 0.52 MB (1 CPU, 5.1k entries) to 0.64 MB gzip (11.6k runs) per shared-cache UUID.
- Decision: AOT stays opt-in (?aot=1), default off (does not win at 4 CPUs, the default plan's CPU count on this host, and the production shared kernel lacks the memory headroom). build-site.sh already ships host/*.mjs (aot*.mjs, aot-spec, aot-store); nothing new to add, and AOT off changes nothing (the exports are inert).
- Not done: the "compute early" pre-warm (not started, on the lead's instruction). Needs a reader for the dyld cache file inside the picked image (the host has no filesystem reader: host/hfs-rootown.mjs only writes), a static function discoverer for the hot list (offsets only), and writing the xnu-aot spec before boot.

## 2026-12-03 Clean rerun, step 1: production kernel (work/site-smp) by CPU count, quiet machine (rerun agent)
- Setup: headed Chrome, `tests/browser/ws-lever-bench.mjs`-style bench (JPEG-polling copy work/rerun/ws-bench-jpg.mjs, `--cpus N`), site-smp served by web/serve.mjs --smp-build, `?multiuser=1&gpu=1&cache=0`, 4 GiB, isa-warm18 `cp -c` clone picked as file, 60 s settle, no boot-arg. One boot per run under work/.timing-lock, after tools/bench/quiet.sh (all runs started quiet: load 1.1-1.5, swap 2.8-3.1 GB, 38 GiB free). One discarded warm-up (4 CPUs) first. Driver work/rerun/run.sh, results work/rerun/results.txt, guest output + screenshots + JSON per run in work/rerun/step1/<run>/ (output.txt = boot log). Order 4,3,2,1,4,3,2,1,4. E-core threads not recorded (powermetrics needs sudo).
- Detection check (warm-up run): clipped JPEG poll vs old full PNG poll agree exactly: window1 32.5 / 32.5 s, window2 15.8 / 15.8 s.
- Seconds, per run (load = 1-min at start / at end of previous-run-end reading in results.txt):
  | run | CPUs | load start | prompt | Dock | window 1 | window 2 |
  |---|---|---|---|---|---|---|
  | warmup | 4 | 1.34 | 51.6 | 108.9 | 32.5 | 15.8 | (discarded)
  | r1 | 4 | 1.42 | 64.2 | 129.9 | 24.6 | 15.7 |
  | r2 | 3 | 1.12 | 87.2 | 163.0 | 23.1 | 14.2 |
  | r3 | 2 | 1.43 | 64.7 | 94.8 | 102.6 | 20.4 |
  | r4 | 1 | 1.32 | 50.6 | 129.5 | 272.7 | 125.0 |
  | r5 | 4 | 1.28 | 62.7 | 115.9 | 28.7 | 15.7 |
  | r6 | 3 | 1.32 | 110.3 | 171.0 | 21.8 | 12.9 |
  | r7 | 2 | 1.46 | 56.7 | 81.8 | 98.7 | 65.0 |
  | r8 | 1 | 1.32 | 56.1 | 146.5 | 255.3 | 140.5 |
  | r9 | 4 | 1.48 | 68.2 | 159.5 | 27.5 | 18.4 |
  Means (n): 4 CPUs (3) prompt 65.0, Dock 135.1, window1 26.9, window2 16.6; 3 CPUs (2) 98.8, 167.0, 22.5, 13.6; 2 CPUs (2) 60.7, 88.3, 100.7, 42.7 (20.4 and 65.0); 1 CPU (2) 53.4, 138.0, 264.0, 132.8.
- 4-CPU prompt on site-smp: 62.7-68.2 s on this quiet machine (warm-up 51.6), so near the earlier ~50 s, and well under the AOT agent's 108-171 s on bi-aot4f. The 3-CPU boots were the slow ones (87, 110 s).
- Spread: 4-CPU Dock 116-160 s on a quiet machine, so the variance is inside the guest/boot, not host load. Two runs of an arm differ by more than 15 % in several columns (Dock 4 CPUs, window2 on 2 CPUs); per the lead no extra runs.
- 2 CPUs: window 1 about 100 s, no open1. output.txt (r3, r7): the `open -a TextEdit` command echo OPEN-41 appears only after the window was seen (about 106 s after the command), i.e. `open` itself returned late; no dialog blocked it. The white window seen is the open/save panel (`[gpu] ... com.apple.appkit.xpc.openAndSavePanelService` logged just before). So on 2 CPUs the launch is slow to the panel and `open` returns even later; on 1 CPU the same pattern at 255-273 s with open1 at 223 s in r4. Window 2 on 2 CPUs: 20.4 vs 65.0 s.
- Verdict: window 1 and 2 are best at 3 CPUs (22.5, 13.6), then 4 CPUs (26.9, 16.6): 3 CPUs is not slower than 4 for TextEdit, in line with the performance-core hypothesis (4 P-cores), but it boots to the prompt slower (87-110 s, n=2). 2 and 1 CPUs are 4x and 10x slower for the first window. 4-vs-3 differences are about the size of the run-to-run spread (n=2-3); not settled.

## 2026-12-03 Clean rerun, step 2: kwemu ceiling replays in headed Chrome 158, quiet machine (rerun agent)
- Setup: tools/kwemu-aot/ceiling/rch.mjs (work/ceiling copy) via work/rerun/run.sh 2, harness work/ceiling/kw/out-ep, traces q9 / ws / l3 (work/aot), repeat 3 in one instance (warm = 3rd repeat). Arms: base (flags 20), epoch (flags 4194324, exact); oracle = flat identity map, no TLB (FLATBITS=32, flags 21), valid only on the clean q9 prefix (3900 of 7609 slices), so the prefix runs base / oracle / epoch all lax. Pass 0 = discarded warm-up, then 3 alternating passes, each its own lock hold after quiet.sh (rc 0 every time; load at start 1.45, 1.34, 1.27; at end 1.87, 1.56, 1.26). Raw: work/rerun/step2/, lines in work/rerun/results.txt.
- Warm ns per guest instruction, passes 1 / 2 / 3, mean:
  | trace | arm | p1 | p2 | p3 | mean | vs base |
  |---|---|---|---|---|---|---|
  | q9 prefix | base | 2.22 | 2.17 | 2.23 | 2.21 | |
  | q9 prefix | oracle (flat) | 2.17 | 2.14 | 2.17 | 2.16 | -2.1 % |
  | q9 prefix | epoch | 2.04 | 2.02 | 2.03 | 2.03 | -8.0 % |
  | q9 | base | 1.51 | 1.50 | 1.53 | 1.51 | |
  | q9 | epoch | 1.43 | 1.41 | 1.43 | 1.42 | -5.9 % |
  | ws | base | 1.48 | 1.47 | 1.49 | 1.48 | |
  | ws | epoch | 1.52 | 1.37 | 1.39 | 1.43 | -3.6 % (-6.8 % without p1) |
  | l3 | base | 1.09 | 1.06 | 1.06 | 1.07 | |
  | l3 | epoch | 0.93 | 0.91 | 0.92 | 0.92 | -14.0 % |
  Host IPC 3.7 (q9, ws) and 4.3-4.5 (l3), as before; oracle executes 117 host insn/guest vs 148 for base on the prefix (-21 %) but the time falls only 2 %.
- Spread between passes under 2 % for every arm except ws epoch (pass 1 and the warm-up pass 0 had ws epoch 1.52 / 1.58 against 1.37-1.39 in passes 2-3; the first ws epoch run in a fresh Chrome is slow, cause not found).
- Verdict: the replays are tight on a quiet machine. The zero-translation oracle gains about 2 % (the old figure under load was 3-5 %): address-translation tricks are not worth building. The validation epoch gains 6-14 % (ws 7 % in the clean passes), confirming it as the first step in the build order of docs/kwemu-ceiling.md. Base numbers here (q9 1.51, ws 1.48, l3 1.07) are 7-13 % lower than the loaded ones in the doc (1.63 / 1.70 / 1.15).

## 2026-12-03 Clean rerun, step 3: WindowServer on its own CPU (wasm_ws_cpu=3), work/bi-ws1-smp, 4 CPUs, quiet machine (rerun agent)
- Setup as step 1 (headed Chrome, JPEG-polling bench copy, isa-warm18 clone as picked file, `?multiuser=1&gpu=1&cache=0&cpus=4`, 4 GiB, 60 s settle), kernel work/bi-ws1-smp, arm A no boot-arg, arm B `wasm_ws_cpu=3`. Discarded warm-up (A), then A B A B A B. Each run under the lock after quiet.sh (rc 0; load at start 1.25-1.47; at end 4.5-6.3, the run's own load). Results work/rerun/results.txt, raw work/rerun/step3/. Earlier results (work/ws1/chrome/runs.txt) untouched.
  | run | arm | load start | prompt | Dock | window 1 | window 2 |
  |---|---|---|---|---|---|---|
  | warmup | A | 1.31 | 75.2 | 108.3 | 41.4 | 18.3 | (discarded)
  | r1 | A | 1.34 | 61.6 | 113.9 | 19.3 | 14.4 |
  | r2 | B | 1.37 | 78.7 | 157.5 | 27.1 | 17.1 |
  | r3 | A | 1.47 | 70.2 | 124.4 | 19.4 | 15.7 |
  | r4 | B | 1.28 | 57.1 | 133.4 | failed | failed |
  | r5 | A | 1.25 | 102.3 | 175.5 | 23.3 | 10.4 |
  | r6 | B | 1.36 | 85.7 | 164.0 | 28.7 | 18.4 |
  Means A (3): prompt 78.0, Dock 137.9, window 1 20.7, window 2 13.5. B (2 complete): prompt 82.2, Dock 160.8, window 1 27.9, window 2 17.8.
- CPU check: all three B boot logs contain "xnu-wasm: wasm_ws_cpu: WindowServer thread ... bound to cpu 3" (the kernel binds every WindowServer thread at thread_setrun); the A logs do not. That the binding keeps WindowServer off the other CPUs was not measured separately (no cheap guest tool reports a per-process CPU).
- r4-B: bench error "page.waitForFunction: Timeout 120000ms exceeded" after Dock (133 s). It was waiting for the guest shell's reply (KS-44, the `pkill Safari/TextEdit` command typed right after Dock); the guest console did not answer within 120 s (output.txt ends in xpcproxy/IOHID noise, nothing from the shell). Same failure as the earlier D2 run. It is a harness fixed-timeout problem with a busy guest, not a crash; the copy vsync-bench-jpg.mjs now waits 600 s there and in the prefs step (the old script is unchanged).
- Verdict: binding WindowServer to its own CPU makes TextEdit about 35 % slower to its first window (27.9 vs 20.7 s) and 30 % to the second (17.8 vs 13.5), and the Dock later (161 vs 138). Direction is the same in every pair; it reverses the earlier noisy hint (21.9 vs 25.7). Keep wasm_ws_cpu off. n is 3 vs 2.

## 2026-12-03 Clean rerun, step 4: display levers (wasm_vsync_hz, Reduce Motion/Transparency), work/bi-smps, 4 CPUs, quiet machine (rerun agent)
- Setup: work/rerun/vsync-bench-jpg.mjs (JPEG polling, console waits 600 s), kernel work/bi-smps, `?multiuser=1&gpu=1&cache=0&cpus=4`, 4 GiB, isa-warm18 clone as picked file, Safari/TextEdit killed after Dock, 60 s settle, TextEdit launched twice. Arms: c60 (wasm_vsync_hz=60), h30, h15, rm (60 Hz + Reduce Motion and Reduce Transparency written at the prompt). Discarded c60 warm-up, then c60 h30 h15 rm twice, interleaved. Every run after quiet.sh rc 0 (load at start 1.15-1.47), under the lock. Raw: work/rerun/step4/ (JSON, output.txt kept; clones and profiles deleted).
  | run | arm | prompt | Dock | window 1 | window 2 |
  |---|---|---|---|---|---|
  | warmup | c60 | 30.1 | 116.4 | 18.1 | 11.7 | (discarded)
  | r1 | c60 | 87.2 | 171.1 | 27.4 | 36.6 |
  | r2 | h30 | 76.7 | 152.9 | 28.5 | 14.4 |
  | r3 | h15 | 30.6 | 98.3 | 33.8 | 19.5 |
  | r4 | rm | 102.8 | 272.0 | 23.4 | 26.2 |
  | r5 | c60 | 49.6 | 121.3 | 27.3 | 15.7 |
  | r6 | h30 | 74.2 | 152.5 | 24.4 | 11.7 |
  | r7 | h15 | 71.2 | 148.5 | 28.5 | 17.0 |
  | r8 | rm | 94.7 | 256.9 | 25.9 | 15.7 |
  Means (n=2): c60 prompt 68.4, Dock 146.2, window 1 27.4, window 2 26.2 (36.6 and 15.7); h30 75.5, 152.7, 26.5, 13.1; h15 50.9, 123.4, 31.2, 18.3; rm 98.8, 264.5, 24.7, 21.0.
- rm Dock time (257-272 s vs 121-171 elsewhere): the prefs step (defaults write, chown, readback) runs at the prompt, after the prompt time and before the Dock wait, and the Dock time is measured from page load, so the prefs step is inside it. The rm Dock number is therefore not comparable with the other arms. The readback was empty again (UA-RM= UA-RT=; the bench's sudo readback does not work in the guest), so that the prefs took effect is not verified here; they were written.
- Noise: on a quiet machine the prompt ranged from 30 to 103 s within the same kernel and arm (warm-up 30.1, r3-h15 30.6, r4-rm 102.8; c60 alone 30.1, 87.2, 49.6). That boot-to-boot spread is the largest noise source left; the TextEdit window times vary less (about 10-20 % between equal arms), except c60 window 2 (36.6 vs 15.7).
- Verdict: no display lever beats control outside the spread. 30 Hz equals control (window 1 26.5 vs 27.4, window 2 13.1 vs 15.7 if the 36.6 outlier is set aside), 15 Hz is worse (window 1 +14 %, window 2 +17 % vs the better c60 run), rm is about -10 % on window 1 but noisy on window 2 (26.2 / 15.7). No default change.

## 2026-12-03 Snapshots with 4 CPUs in real Chrome: save, resume, refusal all work (snapshot agent; EXPERIMENT, nothing deployed)
- Gates (Node 24, nice 15): boot.test work/bi-d19 --cycles 1 all passed (1 CPU regression); tests/snapshot/smp.test.mjs work/bi-smps all passed (4 CPUs, 6 busy jobs, 3 trials: save 6.6-8.9 s, 301-330 MiB -> 92-95 MiB, resume 1.8-4.7 s, hashes equal). Not run: boot.test --cpus 4 --mu.
- Chrome (local preview port 8097, --smp-build work/bi-smps, cpus=4&cache=0, fresh cp -c clone of isa-warm18.img, each run started by tools/bench/quiet.sh at load 1.39-1.41):
  save: prompt 55.5 s, Dock 111.9 s, TextEdit opened and quit, saveMachine() 38.6 s pause (gpu 3.7 s, scan 1.9 s), machine.snap 1,000,982,269 bytes (955 MiB; 3.89 GB raw -> 1.00 GB packed) + disk overlay 313 MB in OPFS.
  resume: resume ok in 7.7 s (memory 7.1 s), saved desktop (Finder, 8:06 PM clock, Dock with the TextEdit recent entry) on screen at 8.4-8.7 s after picking the disk; TextEdit window 16.8 s after `open` (first), 22.2 s (second launch), both by eye (ruler window, Untitled); no crashes. Load 1.4 before, 6.7 after.
  refuse: cpus=2 against the 4-CPU snapshot: "another machine (cpus: saved 4, now 2)", normal boot to prompt 77 s, no crashes.
- Earlier attempt in the same session was void: it hit another agent's server on :8096 (other SMP build), and the harness waited for a `$`-anchored prompt that kernel log lines follow. Fixed in snapshot-chrome.mjs (regex, plus a second TextEdit launch after the resume).
- Harness caveats: the save run's textEditSeen (=Dock time) and desktopOnScreen null in the resume are harness artefacts (white-fraction baseline 0; the saved.png lives in the save out dir); checked by eye instead.
- Resumed TextEdit (17-22 s) is not slow; CPUs 1+ recompile after a resume (only CPU 0's JIT modules are saved) but the effect is not visible next to the fresh-boot 40/15 s. Saving every CPU's JIT modules not needed for now.
- Committed: web/worker.mjs, web/gpu-worker.mjs, web/snapshot.mjs (page side) and tests/browser/snapshot-chrome.mjs.

## 2026-12-04 Daemon trim A/B: B wins clearly (rerun agent)
- Question: does disabling ~125 launchd daemons (tiered disabled.plist / disabled.501.plist, marker xnu-wasm-prep-v2, PREP_VERSION=2) speed boots and app launches? Arms: A = XNU_PREPCHECK=0 (untrimmed), B = prepped. Both measured as second boots from a Chrome profile template (OPFS overlay with a completed boot), 4 CPUs, cache=0, quiet.sh load < 1.5, one run at a time.
- Old A template was bad, not the trim: tmpl-bench waited for the `console shell (pid N)` kernel line, which only appears on the prep boot, so the A template sat 40 min (boot was fine, shell prompt at line 805) while launchd respawned crash-looping jobs (analyticsd, 3000 xpcproxy spawns) and the overlay filled with logs (278k blocks), then the page was killed unclean. A runs inherited that. Fixed (prompt-only regex for PREPCHECK=0), rebuilt from a fresh profile: prompt 87.8, Dock 209.2, 227 spawns, clean shutdown.
- "Second boots slower than first" was not inherent: today's clean second boots are 27-31 s to the prompt (B) vs step1 first boots 51-64 s. The slow pre-reboot runs (A 176-258, B 110) were right after the Mac reboot (spotlightknowledged, IMDPersistenceAgent at 90-100 % CPU, load 3-9) plus the dirty A overlay; URL params of bench.mjs and ws-bench-jpg are identical.
- Results (medians, n=4 per arm, discarded warm-up): A prompt 68.2 / Dock 112.4 / window1 20.6 / window2 10.4; B 31.1 / 54.7 / 18.2 / 11.1. Prompt -54 %, Dock -51 %, first TextEdit window -12 %, second equal. Spawns (xpcproxy) A 246 vs B 102; no crashes, no prep on B timed boots, wifip2pd/analyticsd/softwareupdated/mds only spawn in A. Desktop with Finder/Dock/TextEdit window verified in all runs (settled and te2-after screenshots).
- Caveats: A spread is wide (31-93 s prompt) because respawn storms load the CPU; B tight (27-32). r3/r4 skipped (machine busy). Dock.png screenshots at 20 s after Dock are dark in some runs of both arms (wallpaper not yet drawn), later screenshots show the wallpaper.
- Raw: work/rerun/disable/ab2/, results in work/rerun/results.txt. Committed web/multiuser-prep.sh and web/worker.mjs (trim hunks only).

## 2026-12-04 Shared-memory maximum and device-scaled RAM (maxmem agent), interim
- Evidence so far that Chrome (158, headed, this Mac) accepts a shared memory64 maximum of 9728 MiB: the AOT agent's two 4-CPU boots on work/bi-aot4f (max 9728, tools bumpmax) reached the Dock and a TextEdit window (work/aot-ab/results.txt r1-off, r2-on). Not yet measured: 12288/15360/16384 (probe: work/maxmem/probe.html + probe.mjs, 4 Workers, grow to 10 GiB, RSS before/after).
- Done and committed (86bfbfb): web/compat.mjs pickDram() picks guest RAM from the device (<=2 GiB 512; desktop <=4 GiB 2048, >=8 GiB 4096; capped at half the probed memory limit; XNU_DRAM_MIB wins), documented in docs/any-host.md, test updated.
- Pending (lock queue, work/maxmem/requeue.sh -> all.sh): the probe, relink to work/site-max with the largest accepted maximum, desktop boot + TextEdit with guest vm_stat/memory_pressure at Dock and after TextEdit (work/maxmem/boot.mjs), then tools/smp/build.sh XNU_SHARED_MIB. The owner moved this behind the JIT, kernel-lock and native-libc measurements. Results land in work/maxmem/results.txt and boot-<max>/.

## 2026-12-04 Shared-memory maximum 16384 MiB, measured (maxmem agent)
- Probe (work/maxmem/probe.mjs; headed Chrome 158 for this Mac, fresh profile; first attempt had written nothing: the probe's static server crashed on /favicon.ico, now 404): a shared memory64 with maximum 16384, 15360, 12288 and 9728 MiB: module + instance OK, posted to 4 Workers, grown to 10240 MiB (9500 for 9728): all OK, every Worker reads/writes the top page. RSS of the browser tree: 723-762 MiB before, 782-791 after growing 10 GiB (+~60 MiB, address space only), +~515 MiB after touching 512 MiB. Only console message: the 404. So Chrome takes 16 GiB; no limit found below it.
- Relinked copies of site-smp (shared_memory.mjs, --max-mib 16384, each of the 4 modules differs from site-smp by exactly 1 byte, same size) in work/site-max. Trimmed desktop boot (4 CPUs, 4096 MiB DRAM, cache=0): Dock 195 s, TextEdit window 18 s after open, no guest crashes. tools/smp/build.sh XNU_SHARED_MIB 8192 -> 16384.
- Guest memory pressure (4 GiB guest, vm_stat/memory_pressure, work/maxmem/boot-16384/vm-*.txt): at the Dock free 49.7k of 262k pages (16 KiB), speculative 63k, wired 40.5k, compressor 0 pages, compressions 0, pageouts 0, swapouts 0, "system-wide free 84 %"; after TextEdit free 36k, wired 42k, compressor 0, pageouts 0, free 83 %. No pressure: more guest RAM would not speed anything; XNU_WASM_KVA_GIB=16 kernel not built.

## 2026-12-04/05 (service-wait audit and daemon CPU; worktree agent-a97c1847d9b7dbe17)
- xnu patch 0111 (port/rebuild.txt gets osfmk/ipc/ipc_mqueue.c): boot-arg wasm_ipcwait=1 counts mach_msg receives ending in MACH_RCV_TIMED_OUT per
  process and receive name; `sysctl -n kern.wasm_ipcwait` (any time) also lists threads blocked in a port receive over 1 s and launchd's receive
  rights with queued messages (depth, oldest msgh_id, seqno). Per-process bootstrap lookups: not in the kernel; launchd's own log has them
  ("failed lookup: name = ..., requestor = ..."). Built as a 4-CPU kernel (work/lw-build, smp-tree clone + kwemu stats object); desktop boot in
  Chrome (multiuser, gpu, cpus=4, 4 GiB), dumps at Dock, after TextEdit launch 1 and 2, lock held, load < 1.5 at start.
- Result: no EDR-style wait. Timed-out receives: WindowServer ~1040 in 270 s (avg 19-29 ms, max 2.9-11 s, total 20-30 s) = its polling loop, not a
  held lock; everything else 1-2 receives. launchd's queued messages: 10 -> 22 ports with 1-5 'w00t' (0x77303074) messages, seqno 0 (never taken),
  e.g. com.apple.uiintelligencesupport.agent; async connect pings, no client seen blocked. Nothing worth disabling for waits.
- Found instead: launchd logged 6362 "failed lookup" of com.apple.lsd.modifydb, 340 per plutil process (18 processes, ~2.3 s each) in the prep boot.
  The prep ran ~700 plutil processes (-extract x2 per LaunchDaemon/LaunchAgent plist, -replace per disabled label).
- PREP_VERSION 3: disabled plists written once (heredoc-style XML, existing labels kept), missing-program check in one perl (plutil only for
  binary plists; same moved set as the plutil loop on this Mac's 422 daemons), plus heard (com.apple.accessibility.heard, com.apple.aps.heard) and
  coreaudiod disabled (nothing in this VM has audio; guest CPU per launch interval: heard 11-34 s, coreaudiod 13-26 s, and coreaudiod crashed
  repeatedly in one A run). Not verified: the Open panel and audio-using apps (only TextEdit launched).
- A/B, fresh Chrome profile, production site-smp kernel, n=2 per arm (A = HEAD prep v2, B = v3; bench = work/profile/bench.mjs mode plain),
  seconds: prompt A 165.6/165.7, B 70.3/69.8 (-58 %); Dock A 197.3/193.3, B 96.4/97.4 (-50 %); TextEdit window 1 A 19.5/16.8, B 14.0/14.1;
  window 2 A 9.3/11.9, B 7.6/8.9. Guest CPU, Dock->TE1: A 124/115 s, B 57/57; TE1->TE2: A 233/267, B 52/52. heard and coreaudiod 0 s.
  (First B attempts ran against a stale server of arm A on the same port; discarded. Trees: scratch copies of the worktree with the built page.)
- Not done: iconservicesagent's cache (the probe boot died, "page closed"; it recurs per launch, 24-33 s in A, so not a one-time build), secinitd and
  openAndSavePanelService (still 6-15 s per launch in B: top rows of B's launch interval).
- Merged into main (coordinator): prep v3 (web/multiuser-prep.sh, PREP_VERSION 3), with one fix. mkplist rewrote every existing label as true; it now keeps
  each existing true/false value and only sets our labels true (as the old plutil -replace did). Tested on host plists. Patch 0111 (wait counters) stays
  on the branch: diagnostic only, kept out of the production kernel build.

## 2026-12-05 iconservicesagent's Metal kernels (gpu-stitch branch)
- Premise checked and found wrong: the GPU path does NOT lack CoreImage's kernels. With XNU_GPU_LIBLOG=1 (new, host/gpu.mjs: logs each library, function and compute pipeline per process) a desktop boot shows iconservicesagent
  loading ci_stdlib/ci_filters (file_type 1, 228/612 functions), both stitchable libraries (229/563) and then making 114 one-function stitched libraries
  (newLibraryWithStitchedDescriptor -> the plugin runs Apple's MTLCompiler in the guest, xcmCodeGenRequest) whose compute pipelines run on the host GPU (122 pipelines,
  no drops, no refusals, pipelineErrors 0). The four "no function _outerGorS/_innerGorS/_lanczosDownH/V in the library" lines are benign: CoreImage asks ci_stdlib_stitchable
  first, then finds the name in ci_filters_stitchable (the next log line is "function _outerGorS type 5 of library 4921932 bytes"). Patch 0006 (stitched signature, HASH) already
  made those libraries load. Offline: all 14 CoreImage metallibs parse (ci_filters 612 functions, ci_uberwrapper 756, ...), tried with a fresh wasm of HEAD's sources.
- Real cost: the 114 stitched libraries are only 10 distinct (ci_lanczosDownH_affine x32, ..._lanczosDownV x32, ci_clampRect_* x16 each, ...), each a full run of Apple's LLVM under
  emulation, with no reply cache in XnuCpuMetal (the AdrenoMetal front end has one). Fix: patches/xnulinux/0004: replies of MTLCompiler kept by SHA-256 of (compiler path/size/mtime, OS build,
  request type, request) in memory and in <cacheDir>/codegen/*.reply (checked by length, SHA-256 and MTLB magic; written by rename; XNU_CPU_METAL_NO_CODEGEN_CACHE=1 turns off).
- A/B, Chrome, 4 CPUs, A B B A, fresh clone of work/isa-warm18.img per run, same wasm and kernel; A = rebuilt plugin without 0004, B = with (bundle staged by a path-limited chown: the
  repo's stage script's hfs-rootown --from turns the booted image's guest-made files into root's and breaks tccd/WindowManager; first attempt void for that reason).
  iconservicesagent guest CPU at Dock / after TextEdit 1 / after 2: A 42.9/58.4/59.9, 41.7/58.3/58.3; B 27.9/45.3/48.6, 28.3/44.7/46.4 (-14.5 s, -34 % at Dock; per-launch increment 16-17 -> 17).
  Prompt A 70.3/71.3, B 70.3/70.8; Dock A 92.9/102.9, B 90.9/96.9; TextEdit window 1: 14/14.1/14/14 all arms; window 2 A 8.9/7.7, B 8.9/9.0. No crashes. Wall time is unchanged (other CPUs absorb it).
  Fresh image per run, so only the in-memory memo is measured; the disk cache is untested (a second boot on the same image was not run).
- Seen: B's TextEdit window and Dock icons render correctly (work/gst-out/ab-B1/te1-seen.png). Not checked: the Open panel, Finder windows.
- Left: ~28 s remain by Dock = the 10 distinct compiles + CoreImage's own work; a pre-warmed cache at prep time (user's own compiler output, never committed), or resolving the DAG
  in AirWgsl instead of Apple's compiler. The bundle on the image must be rebuilt/staged with 0004 (build.sh applies it; stage a booted image without hfs-rootown --from).

## 2026-12-05 Chrome snapshots re-measured on the release kernel; format 3; resume button (snapshot agent; EXPERIMENT, branch snap-fmt3, nothing deployed)
- Setup: tests/browser/snapshot-chrome.mjs (--keep 1, --resave N; loads Playwright from the main checkout), release kernels work/site-main-bi + work/site-main-smp, 4 CPUs, cache=0, a cp -c clone of work/isa-warm18.img, fresh Chrome profile, every run under lock.sh + quiet.sh. Results: work/snapcycle/{base3,f3a,f3b,f3c,s1,s2,ui1-6}.
- Bug found (stamp): a fresh image's one-time prep boot runs single-user, so web/worker.mjs puts `-s` in front of XNU_BOOTARGS; the stamp's env hash then differed from every later boot of the prepared image ("another machine (env: ...)"): a snapshot made after a first boot was never resumable. The stamp now ignores a leading -s (web/snapshot.mjs).
- Bug found (mine, fixed before commit): the page's new per-boot `resume` option passed resume:false and overrode ?resume=1, so two "resumes" (f3a, f3b) were plain boots of the disk with its overlay (TextEdit reopened by macOS, clock off). Lesson: a resume is proven by the saved shell variable / the absent post-save file, or the [snapshot] lines, not by a desktop screenshot.
- Old format (main), 4 CPUs, desktop with TextEdit open: save pause 37.5 s (base3), 1.03 GB file, 3.79 GB raw, gpu 3.6 s, scan 1.4 s, overlay 60 MB.
- Format 3 (web/snapshot.mjs: 256 KiB units, SHA-256 per unit by WebCrypto, zero skip, incremental append, K=10 parallel native gzip; draft by an earlier agent from work/snap-tree, first run here): save pause 38-40 s (f3a-c; raw 4.6 GB because units are bigger than pages: packMs 341 s summed over ~10 streams, native CompressionStream is the limit), file 0.98-1.03 GB. Incremental re-save 30 s later with the desktop running: 11.9-12.1 s (4,3k units written, 13.5k reused, 198 MB appended; file grows to 1.18 GB, compaction when > 1.6x live + 64 MiB).
  Resume (f3c, picked file -> saved desktop on screen): resume message 9.2 s (resume 8.6 s: verify 1.4 s, unpack 61.9 s summed over the streams, memory loop 6.4 s), first GPU frame 9.3 s, saved desktop on screen 9.4 s, no crashes. A document opened into the already-running TextEdit: window on screen 4.9 s after the command (includes the shell command and 1 s polling). Cold Calculator: NOT measured (the screen-diff fired on TextEdit's window going inactive; the Dock shows the icon only).
  1 CPU single-user: save 4.2 s (85 MB), resume 0.46 s (old format 0.93-1.04 s), saved shell variable back, post-save file absent.
- Integrity: every stored block carries a checksum of its stored bytes; openMachine checks all of them (and the manifest) before the page touches the disk overlay or memory (1.4 s on 1 GB); a damaged file is refused with a message and the page boots normally. Per-unit hashes are still checked during the restore.
- UI (web/ui/src/App.svelte, web/main.mjs peekSnapshot): "Save desktop for next visit" appears once a full-boot desktop has drawn (says the machine pauses for about 40 s); after choosing a disk that has a matching snapshot (name-size-date key) a "Resume desktop (saved <time>, <size>)" button appears beside Boot; Boot stays the fresh default; a stamp mismatch boots fresh with "Not resumed (why)". Tested in Chrome on a single-user snapshot (tests/browser/snapshot-ui.mjs): button shown, click resumes in 0.73 s, [snapshot] lines present. OPEN: in that test, typing into the shell after the page-driven resume (3 s later) produced no echo in 60 s, whereas the harness path (?single=1&snapshot=1&resume=1, same typing API) works; not caused by XNU_YIELD (tried). Unresolved: must be understood before the button is relied on.
- Not done: no automatic save; zstd/lz4 in Workers would be the way to cut the 40 s pause (native gzip is the limit); other CPUs' JIT caches are not saved; a resume with the production 16384 MiB kernel not run (served the 8192 MiB site-main-smp).

## 2026-12-05 Fast Chrome snapshots: wasm32 LZ4 + parallel codec Workers + zero-unit skip (merged on main, NOT deployed)
- Replaced native `CompressionStream('gzip')` (341 s CPU / ~40 s wall pause on a 4 GiB desktop save) with a standalone 3.3 KiB wasm32 LZ4 block codec (`tools/snap-lz4/lz4.zig` -> `web/snap-lz4.mjs`, framed `[flag:1][rawLen:u32le?][payload]`, 506 MiB/s compress / 915 MiB/s decompress single-threaded in Node 24, 9.5x faster than gzip per core; `gzip`, `deflate-raw`, and `none` remain readable/selectable via `XNU_SNAP_CODEC`).
- Added fast 4x-unrolled `u32` zero-unit skipping before copy/hash (avoiding >4 GiB 32-bit shift truncation bugs; guarded by a 5 GiB `SharedArrayBuffer` unit test in `tests/snapshot/fmt3.test.mjs`) and a pool of up to 8 dedicated codec Workers (`web/snap-codec-worker.mjs`) reading/writing `SharedArrayBuffer` directly in parallel during 4-CPU save/restore (and transferring buffers for non-shared 1-CPU memory, with synchronous in-process fallback when `Worker` is unavailable).
- Fixed two smaller issues on the way: `tests/browser/snapshot-ui.mjs` had timed out only on `/root# $/` (because `[snapshot] resume:` prints after `root# `, not a broken console); `web/compat.mjs` `defaultCpus()` no longer forces 1 CPU for `?snapshot=1`/`?resume=1`; `web/worker.mjs` now computes `XNU_DRAM_MIB` before cloning `m.env` into `smp.others.env`. Updated `web/ui/src/App.svelte` save/resume estimates.
- Gates (Node 24): `tests/snapshot/lz4.test.mjs` (edge sizes, repeating offsets, 300 fuzz buffers, 200 corrupt mutations) pass; `tests/snapshot/fmt3.test.mjs` (lz4, lz4-SAB, gzip, none, incremental append, live-block corruption refusal, 5 GiB >4 GiB SAB) pass; `tests/snapshot/format.test.mjs` 14/14 pass.
- Chrome (real headed Chrome, production 16384 MiB kernel `work/site-main-smp`, `work/site-main-bi`, fresh `cp -c` clone of `work/isa-warm18.img`, fresh profile):
  - Single-user UI (`work/snapcycle/lz4-ui1`, quiet load 1.36): save `4.28 -> 0.84 s` (109.9 MB vs 85.5 MB), memory restore `470 -> 144 ms` (`loopMs 414 -> 73 ms`), Resume button + shell echo `ok: true`.
  - 4-CPU desktop UI, 1024 MiB DRAM (`work/snapcycle/lz4-desk2`, quiet load 1.24): full save `2.42 s` (454 MiB), incremental re-save 30 s later `2.72 s`, Resume button to saved desktop on screen `2.07 s` (`memMs 0.96 s`), console echo `true`, 0 crashes.
  - 4-CPU desktop UI, 4096 MiB DRAM (`work/snapcycle/lz4-desk3`, start load 2.29, apples-to-apples vs `f3c`'s 4.6 GB raw): full save **`40.19 -> 5.26 s`** (7.6x faster; `packMs 341 -> 6.89 s`, `gpuMs 3.67 -> 1.09 s`, file `1.03 -> 1.39 GB`), incremental re-save **`12.20 -> 3.91 s`** (11.2k dirty units vs 4.3k), Resume button to saved desktop on screen **`9.4 -> 5.18 s`** (`resume 4.44 s`, `memMs 3.87 s`, `loopMs 6.4 -> 1.94 s`, `verifyMs 1.83 s`), console echo `true`, open `/tmp/a.txt` into running TextEdit `4.92 s`, 0 crashes (screenshots `saved.png`, `resumed.png`, `doc-final.png` verified by eye).

## 2026-12-06 Desktop speed stack: PGD-banked TLBs, 4-way 65K SMC marks, persistent shared-cache + append-only overlay AOT, AOT lifter opts, fixed shared-cache slide, unlocked GPU/surface calls, Prep v4 (merged on main, NOT deployed)
- **PGD-banked TLBs + private shootdown preservation** (`patches/kwemu/0026-0028`, `port/osfmk-wasm/wasm_pmap.c`, `wasm_user.c`, `port/smp/xnu_smp.c`): 8 per-PGD TLB banks at 16 MiB (`curBank` via `cur_tlb` pointer), 8-slot per-pmap flush-log replay on bank hit (`kw_set_pgd_gen` / `kw_bank_gen`), `XNU_SMP_FL_SHARED` bit 63 separating shared vs private shootdowns (`kw_flush_tlb_range_gen(..., ~0ULL)` keeps other banks intact and leaves `shared_gen` / `bank_meta[active_bank].gen` intact on small private flushes), and `xnu_wasm_shared_code_changed` when executable mappings shrink `pmap->reserved3`.
- **4-way 65,536-entry SMC `marks` table (`mark_aot`)** (`patches/kwemu/0028`): diagnosed via `Prof.shared_stale` that the 1-way 4,096-entry `marks` table overflowed into `mark_wild` once 13k+ AOT shared-cache functions touched ~8k physical pages, forcing normal stack/heap stores onto `codeStore()` (634K `sharedStale()`/CPU, 27.8M AOT `validates`/CPU). Upgrading to 4-way 65,536-entry `marks` with `mark_aot` surviving `resetNursery()` cut `shared_stale` 111x (634K -> 5.7K/CPU), AOT `validates` 8.8x (27.8M -> 3.1M/CPU), `str64Hb` 40x, `stp64Hb` 191x, and `kw_run` CPU time by 24-32%.
- **Fixed-slide shared cache (`wasm_sr_noslide=1` default)** (`patches/xnu/0111`, `port/rebuild.txt`): shared cache maps at slide `0x0` under `#ifdef __XNU_WASM__` even without `-disable_aslr`, so OPFS AOT hits on probe 1 (0.1 ms) across boots.
- **Persistent OPFS AOT modules + append-only incremental overlays + snapshot-resume safety** (`host/aot.mjs`, `host/aot-worker.mjs`, `host/aot-spec.mjs`, `host/aot-store.mjs`, `host/kernel.mjs`, `web/worker.mjs`, `web/snapshot.mjs`): fixed OPFS module keying (`kwVer`), atomic shared-cache-only `mod-*.bin` save before `.aot`, startup `await ready`, multi-CPU coalesce + growth throttle, and 16 MiB `ol` cap (`room / 8`). Added append-only incremental overlays (`exclude()` + monotonically advancing `nextSlot` so zero table slots are ever reused/overwritten) keeping Module 1 (~14.6k shared-cache functions, loaded from OPFS in ~27 ms translate) permanently hot in V8 TurboFan while appending app-binary deltas (24k-27k total AOT functions, ~1.5M ARM64 insns, ~78.5% of guest instructions in AOT). Cleared `cpu.priv.a64.aot = .{}` in `hostReset` and added `aot.ensureCpu` so snapshot resume cleanly re-attaches AOT; lowered AOT `max_depth` 400 -> 128 to prevent V8 Liftoff Worker stack overflow on deep recursion; enabled `XNU_AOT=1` by default for multi-user boots (`?aot=0` opts out).
- **AOT lifter optimizations** (`patches/kwemu/0028`, `src/a64/jit/aot.zig`): always-on intra-block `deadFlags` (safe with `F.exact_flags`), single-load `lookup()` checking `shared_gen_cmp || chain_gen_cmp` (cut `hFind` 8-16x across traces), dense packed `{gen, ei}` `link_gen` in `guard()` eliminating random `r.tab` chases on direct `BL`, and interprocedural fixed-point `may_write` register preservation across intra-module calls. Bit-exact on all 135,751 slices (1.37B real macOS instructions: `q9`, `ws`, `l3`), improving warm ns/insn on all three (`q9` 1.79 -> 1.74, `ws` 1.64 -> 1.58, `l3` 1.37 -> 1.33). Block JIT threshold tuned to `-Dkwemu-jit-threshold=131072`.
- **Kernel lock + display + Prep v4** (`port/osfmk-wasm/wasm_user.c`, `port/smp/xnu_smp.c`, `host/smp/smp.mjs`, `gpu-channel.mjs`, `port/iokit-wasm/XNUWasmDisplay.cpp`, `web/multiuser-prep.sh`, `web/worker.mjs` `PREP_VERSION = 4`): lock-free budget exits + unlocked `gpu_submit`/`surface_cpu` by default (`tLock` 88.7 -> 77.0 s); default `gVSyncHz = 30` (display still advertises 60 Hz; `wasm_vsync_hz=60` overrides); Prep v4 disables 5 idle boot CPU burners (`dasd`, `wallpaper.agent`, `mobileassetd`, `axassetsd`, `eligibilityd` — 49.3 CPU-s measured), cutting processes at Dock 200 -> 166 and guest CPU at Dock 289.8 -> 210.7 s (-27.3%).
- **Correctness gates (all green, 0 failures)**:
  - `zig build test -Doptimize=ReleaseFast` (full unit/fuzz/AOT/lockstep suite) + `test/a64-test.mjs` + `test/smp/smp.mjs` (4-CPU SMP litmus, `atomics=true`, `mib=16`, `--reps 2 --seed 7`, 0 errors) + `test/no-splat.mjs` (0 `v128.load*_splat`).
  - `tests/smp/*.test.mjs` (19/19 pass), `tests/aot/{spec,module-store,shared-module}.test.mjs` (all pass), `tools/check_build_paths.py` (0 hits across all 4 shared wasm outputs), from-scratch `git apply` verification of `patches/kwemu/0001..0028` against pinned `c4a2fb0` (0 diff).
- **Chrome 4-CPU 4096 MiB desktop alternating A/B (`ab2`, n=2: B1, S1, B2, S2, zero extra query/boot flags on S; real headed Chrome, M5 4P+6E host)**:
  - Baseline (`main`, `site-main-smp`, `isa-warm18.img`): `prompt` 70.2 / 30.6 s (mean 50.4), `dock` 123.4 / 102.4 s (mean **112.9 s**), `window1` 18.0 / 14.3 s (mean 16.2), `window2` 11.7 / 13.0 s (mean 12.4), 3 `analyticsd` crashes/run.
  - `speed-stack` (`site-bank16`, Prep v4, warm OPFS AOT, defaults only): `prompt` 33.1 / 29.1 s (mean **31.1 s**, **1.62x**), `dock` 57.2 / 60.2 s (mean **58.7 s**, **1.92x**), `window1` 11.6 / 10.3 s (mean **11.0 s**; 5.2-7.7 s on quiet load), `window2` 7.7 / 7.7 s (mean **7.7 s**; 5.1-5.2 s on quiet load), **32 fps** (16.7 over 10 s), **0 crashes**, screenshots visually verified.
  - Cold first-visit boot (`ab-S0-warmup`, zero OPFS AOT/shader cache, zero flags): `prompt` 30.6 s, `dock` 61.2 s, `window1` 14.1 s, `window2` 7.7 s, 0 crashes.
  - **4-CPU 4096 MiB snapshot save + resume** (`snap-final`, `site-bank16` + AOT + banked TLB + `snap-fmt3` LZ4): full save **4.23 s** (`saveWall` 4.61 s, 1.21 GB, vs 40.19 s before = **9.5x faster**), resume **3.36 s** (`resumeMsg` 3.98 s, first GPU frame **4.03 s**), TextEdit after resume **8.68 / 7.63 s**, AOT stored module (12,925 funcs) + append-only overlays (+990, +2,583 funcs) re-attached seamlessly, **0 crashes**.
- **Hardware scaling note (M5 4P+6E)**: 6 CPUs + 8192 MiB DRAM boots cleanly in Chrome (`prompt` 29.1 s, 0 crashes), but 4 CPUs + 4096 MiB is fastest (`dock` 57-60 s vs 79.3 s on 6 CPUs) because E-cores hold the Big Kernel Lock slower and 8 GiB increases host swap pressure.
