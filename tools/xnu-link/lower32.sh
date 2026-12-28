#!/bin/bash
# The kernel for browsers without WebAssembly memory64 (Safari 26, so every
# iOS browser): binaryen's --memory64-lowering turns xnu.wasm and kwemu.wasm
# into modules with a 32-bit memory and table (addresses stay i64 values in
# the code, wrapped at each access). Linear memory then tops out at 4 GiB, so
# the kernel must keep its VA below that: build it with
#   XNU_EXTRA_CFLAGS=-DXNU_WASM_KVA_GIB=4 XNU_EXTRA_REBUILD=port/kva4-rebuild.txt \
#     bash tools/xnu-node/boot-iter.sh CFG OBJ OUT
# (mach/arm/vm_param.h; smaller zone and IOKit pageable maps, DRAM <= 1 GiB).
# Usage: lower32.sh OUT   -> OUT/xnu32.wasm, OUT/kwemu32.wasm (web/compat.ts plan() loads
# them where memory64 is missing, or with ?w32=1). kwemu's JIT tier emits memory64 modules,
# so the page turns it off for this build (XNU_JIT=0).
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT=$1
WASM_OPT=${WASM_OPT:-wasm-opt}
top=$(node -e '
const fs = require("fs"); const b = fs.readFileSync(process.argv[1]);
const m = new WebAssembly.Module(b);
// the VA top lives in the data segment: instantiate with dummy imports and read vm_max_kernel_address
const imp = {}; for (const i of WebAssembly.Module.imports(m)) { (imp[i.module] ??= {})[i.name] = () => 0; }
const ex = new WebAssembly.Instance(m, imp).exports;
const dv = new DataView(ex.memory.buffer);
console.log(((dv.getBigUint64(Number(ex.vm_max_kernel_address.value), true) + 1n) >> 20n).toString());
' "$OUT/xnu.wasm")
if [ "$top" -gt 4096 ]; then
  echo "lower32: $OUT/xnu.wasm reaches $top MiB of kernel VA; build it with XNU_WASM_KVA_GIB=4 (see above)" >&2
  exit 1
fi
F=(--enable-memory64 --enable-bulk-memory --enable-simd --enable-mutable-globals --enable-sign-ext
   --enable-nontrapping-float-to-int --enable-multivalue --enable-reference-types)
"$WASM_OPT" "${F[@]}" --memory64-lowering "$OUT/xnu.wasm" -o "$OUT/xnu32.wasm"
"$WASM_OPT" "${F[@]}" --memory64-lowering "$OUT/kwemu.wasm" -o "$OUT/kwemu32.wasm"
python3 "$ROOT/tools/xnu-link/kwemu_layout.py" "$OUT/xnu32.wasm" "$OUT/kwemu32.wasm"
echo "lower32: kernel VA top $top MiB; $(wc -c < "$OUT/xnu32.wasm") + $(wc -c < "$OUT/kwemu32.wasm") bytes: $OUT/xnu32.wasm, $OUT/kwemu32.wasm"
