#!/bin/bash
# The default airwgsl_js.wasm (work/m2w/target-js/..., what run.mjs and the tests take) from the checkout's sources:
# a fresh tree (source.sh), its build, then the file replaced in one step.
#   gpu/metal2webgpu/airwgsl-js/default.sh
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../../.." && pwd); M2W=${M2W:-$ROOT/work/m2w}
OUT=$M2W/target-js/wasm32-unknown-unknown/release; T=$(mktemp -d "$M2W/airwgsl-js.XXXXXX"); trap 'rm -rf "$T"' EXIT
"$ROOT/gpu/metal2webgpu/airwgsl-js/source.sh" "$T/tree" >/dev/null
"$T/tree/build.sh"
mkdir -p "$OUT"; cp "$T/tree/airwgsl_js.wasm" "$OUT/.airwgsl_js.new"; mv "$OUT/.airwgsl_js.new" "$OUT/airwgsl_js.wasm"
node "$ROOT/gpu/metal2webgpu/airwgsl-js/source-id.ts" "$OUT/airwgsl_js.wasm"; shasum -a 256 "$OUT/airwgsl_js.wasm"
