#!/bin/bash
# One machine-layer iteration: compile port/osfmk-wasm/*.c, link the kernel
# with stubs for the rest, and run kernel_bootstrap() in Node until the next
# missing piece. Needs the XNU objects from a previous run (OBJ_DIR) built by
# LLVM 18 (XNU_CC=clang), see agent-log.md.
# Usage: boot-iter.sh CFG_DIR OBJ_DIR OUT_DIR
# XNU_EXTRA_CFLAGS: more compiler flags for the port and rebuilt tree files;
# XNU_EXTRA_REBUILD: a file listing more tree files to rebuild (port/rebuild.txt format),
# e.g. port/kva4-rebuild.txt with XNU_EXTRA_CFLAGS=-DXNU_WASM_KVA_GIB=4 (tools/xnu-link/lower32.sh).
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
CFG=$1; OBJ=$2; OUT=$3
mkdir -p "$OUT/port/obj"
cp -r "$OBJ/../stubs" "$OUT/port/" 2>/dev/null || true
. "$ROOT/tools/env.sh"
# IOHIDFamily built in (tools/xnu-hid): headers, iig output, personalities
# (again whenever the generators, not the tests next to them, or the IOHIDFamily patches change; prepare.sh publishes by renames: a stale personality table made IOKit ask user space for the kext)
if [ ! -f "$W/hidgen/stamp" ] || [ -n "$(find "$ROOT"/tools/xnu-hid/{prepare.sh,personalities.py,defs-macos26.py,sources.txt} "$ROOT/patches/IOHIDFamily" "$W/IOHIDFamily-defs" -newer "$W/hidgen/stamp" 2>/dev/null | head -1)" ]; then bash "$ROOT/tools/xnu-hid/prepare.sh" > /dev/null; fi
{ ls "$ROOT"/port/osfmk-wasm/*.c | sed 's/^/osfmk:/'; ls "$ROOT"/port/iokit-wasm/*.cpp | sed 's/^/iokit:/'; ls "$ROOT"/port/bsd-wasm/*.c | sed 's/^/bsd:/'; [ -z "${XNU_SMP:-}" ] || echo "osfmk:$ROOT/port/smp/wasm_smp.c"; cat "$ROOT/port/reuse.txt" "$ROOT/port/rebuild.txt" ${XNU_EXTRA_REBUILD:+"$XNU_EXTRA_REBUILD"} | grep -v '^#' | grep .; ls "$HFS_SRC"/core/*.c "$HFS_SRC"/core/*.cpp "$HFS_SRC"/hfs_encodings/hfs_encodinghint.c | sed 's/^/kext:/'; ls "$PTHREAD_SRC"/kern/*.c | sed 's/^/pthread:/'; ls "$XNU_GEN"/src/ioconf.c | sed 's/^/bsd:/'; ls "$XNU_GEN"/mig/src/mach/mach_vm_server.c | sed 's/^/osfmk:/'; ls "$W"/libdispatch/src/firehose/firehose_buffer.c | sed 's/^/bsd:/'; bash "$ROOT/tools/xnu-hid/list.sh"; } > "$OUT/port.txt"
# Incremental (.d files); drop objects whose source left the list (stale duplicates).
python3 "$ROOT/tools/xnu-node/prune_objs.py" "$OUT/port.txt" "$OUT/port/obj"
t0=$(date +%s); python3 "$ROOT/tools/xnu-triage/tri3.py" --jobs "${XNU_JOBS:-$(getconf _NPROCESSORS_ONLN)}" --incremental --only-wasm --obj --extra-flags="-O1 -DMOCKFS=1 ${XNU_EXTRA_CFLAGS:-}" "$OUT/port" $(cat "$OUT/port.txt") | tail -1
# port/raw: no XNU headers (the sysreg/WFE hooks the XNU objects call)
# XNU_SMP=1: several CPUs (port/smp; docs/smp-plan-2.md). Then also XNU_EXTRA_CFLAGS=-DXNU_WASM_SMP=1 and XNU_SHARED_MIB.
RAWS=$(ls "$ROOT"/port/raw/*.c); RAWF=""
if [ -n "${XNU_SMP:-}" ]; then RAWF="-DXNU_WASM_SMP=1"; fi
for f in $RAWS; do
  "${XNU_CC:-clang}" --target=wasm64-unknown-unknown -O1 -ffreestanding -nostdinc $RAWF $(python3 "$ROOT/tools/prefix_map.py") -c "$f" \
    -o "$OUT/port/obj/raw__port__$(basename "$f").o"
done
if [ -n "${XNU_SMP:-}" ]; then
  "$XNU_CC" --target=wasm64-unknown-unknown -O1 -matomics -mbulk-memory -ffreestanding -nostdinc -DXNU_SMP_KERNEL=1 ${XNU_SMP_CFLAGS:-} -c "$ROOT/port/smp/xnu_smp.c" -o "$OUT/port/obj/raw__smp__xnu_smp.c.o"
else rm -f "$OUT/port/obj/raw__smp__xnu_smp.c.o"; fi
python3 - "$OUT/port/results.json" <<'EOF'
import json, sys
for f, a, w, rc in json.load(open(sys.argv[1])):
    if rc:
        print('PORT FILE FAILED:', f, w[:3])
        sys.exit(1)
EOF
t1=$(date +%s); "$ROOT/tools/xnu-link/stub_link.sh" "$CFG" "$OUT/link" "$OBJ" "$OUT/port/obj" | tail -2
python3 "$ROOT/tools/xnu-link/table32.py" "$OUT/link/xnu.wasm" "$OUT/xnu-noasync.wasm" > /dev/null
# arm64's division semantics (x / 0 = 0, no trap): XNU divides by values that can be 0
node "$ROOT/tools/xnu-link/arm64_div.ts" "$OUT/xnu-noasync.wasm" "$OUT/xnu-noasync.wasm"
# --fpcast-emu: XNU calls many functions through pointers of another type
# (casts to VOPFUNC, thread_continue_t, strategy routines returning int, ...);
# arm64 does not care, a wasm call_indirect traps. binaryen gives every
# address-taken function a thunk of one uniform signature (16 x i64 -> i64).
# Asyncify: kernel threads are fibers the host switches (wasm_cswitch.c). Only
# needed where JSPI is missing (Node 22); the browser build can skip it.
# Unoptimized by default (seconds). ASYNCIFY_OPT=-O1: about a minute on 2 cores, 51.8 -> 29.6 MB, and
# host CPU -19..-29 % on single-user command mixes (agent-log, perf fork, 2026-11-30); off until a desktop
# boot is measured with it. For a finished build: tools/xnu-link/opt-kernel.sh.
t2=$(date +%s); "$WASM_OPT" --enable-memory64 --enable-bulk-memory --enable-sign-ext --enable-mutable-globals \
  --enable-nontrapping-float-to-int ${XNU_SMP:+--enable-threads} --fpcast-emu --pass-arg=max-func-params@16 \
  --asyncify --pass-arg=asyncify-imports@xnu_host.fiber_switch \
  ${ASYNCIFY_OPT:-} -g "$OUT/xnu-noasync.wasm" -o "$OUT/xnu.wasm"
# kwemu (pithings/unkernel, GPL): its own module over the kernel's memory, its
# data and stack at the kernel's xnu_wasm_emu_area (port/osfmk-wasm/wasm_user.c)
# kwemu's JIT tier (kwemu-jit.o: hot blocks compiled to wasm modules the host
# instantiates into kwemu's table, host/kernel.ts kw_host_jit_*); its modules
# import a table64, so this module keeps its 64-bit table (no table32.py).
KWEMU_O=${KWEMU_O:-$W/unkernel/zig-out/lib/kwemu-jit.o}
EMU=$(python3 "$ROOT/tools/xnu-link/export_addr.py" "$OUT/xnu-noasync.wasm" xnu_wasm_emu_area)
# (no --stack-first: that put kwemu's stack at 0..256 KiB of the shared memory,
# over the kernel's read-only data; kwemu_layout.py fails the build if it happens)
zig wasm-ld -mwasm64 --no-entry --import-memory --global-base="$EMU" -z stack-size=262144 --export-table --export=__data_end \
  $(for f in kw_cpu_init kw_run kw_set_pgd kw_flush_tlb_all kw_flush_tlb_range kw_clear_reservation kw_code_changed \
      kw_abi_version kw_set_pac_keys kw_set_tpidrro kw_set_counter kw_set_isa kw_isa_supported kw_host_reset; do echo "--export=$f"; done) \
  --export-if-defined=kw_debug_stats --export-if-defined=kw_debug_counts --export-if-defined=kw_debug_cpu_of_jit_buf --export-if-defined=kw_flush_tlb_range_pgd --export-if-defined=kw_shared_code_changed --export-if-defined=kw_set_pgd_gen --export-if-defined=kw_bank_gen --export-if-defined=kw_set_shared_region --export-if-defined=kw_flush_tlb_range_gen \
  $(for f in kw_aot_build kw_aot_reuse kw_aot_area kw_aot_link kw_aot_register kw_aot_translate kw_aot_collect kw_aot_config kw_aot_ready kw_aot_reset kw_aot_hbs kw_aot_seen_at kw_aot_snapshot kw_aot_counters kw_aot_peek; do echo "--export-if-defined=$f"; done) \
  "$KWEMU_O" -o "$OUT/kwemu64.wasm"
case "$KWEMU_O" in
  *-jit.o) cp "$OUT/kwemu64.wasm" "$OUT/kwemu.wasm" ;;
  *) python3 "$ROOT/tools/xnu-link/table32.py" "$OUT/kwemu64.wasm" "$OUT/kwemu.wasm" > /dev/null ;;
esac
python3 "$ROOT/tools/xnu-link/kwemu_layout.py" "$OUT/xnu-noasync.wasm" "$OUT/kwemu.wasm"
# XNU_SHARED_MIB=8192 (the kernel's VA top; docs/smp-plan-2.md S0): the same kernel and kwemu on a shared memory, in $OUT/shared.
# Reserve +1024 MiB of virtual headroom above the VA top so multi-CPU AOT registries (host/aot.ts) can mem.grow(),
# capped at 16384 MiB (262144 pages, V8's Memory64 implementation maximum).
if [ -n "${XNU_SHARED_MIB:-}" ]; then
  SHARED_MAX_MIB=$((XNU_SHARED_MIB + 1024))
  [ "$SHARED_MAX_MIB" -gt 16384 ] && SHARED_MAX_MIB=16384
  mkdir -p "$OUT/shared"
  node "$ROOT/tools/xnu-link/shared_memory.ts" primary "$OUT/xnu.wasm" "$OUT/shared/xnu.wasm" --max-mib "$SHARED_MAX_MIB"
  node "$ROOT/tools/xnu-link/shared_memory.ts" secondary "$OUT/xnu.wasm" "$OUT/shared/xnu-cpu.wasm" --max-mib "$SHARED_MAX_MIB"
  node "$ROOT/tools/xnu-link/shared_memory.ts" import "$OUT/kwemu.wasm" "$OUT/shared/kwemu.wasm" --max-mib "$SHARED_MAX_MIB"
  node "$ROOT/tools/xnu-link/shared_memory.ts" import-nodata "$OUT/kwemu.wasm" "$OUT/shared/kwemu-cpu.wasm" --max-mib "$SHARED_MAX_MIB"
fi
t3=$(date +%s); echo "[iter] compile $((t1-t0))s link $((t2-t1))s asyncify $((t3-t2))s"
node "$ROOT/tools/xnu-node/run.ts" "$OUT/xnu.wasm" --boot ${XNU_RAMDISK:+--ramdisk "$XNU_RAMDISK"} ${XNU_DISK:+--disk "$XNU_DISK"}
