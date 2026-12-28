#!/bin/bash
# The translator over every function of every metallib of this Mac (like tools/xnu-isa for instructions): what it refuses,
# by kind and count, against the checked-in baseline. Nothing of Apple's is kept: only counts.
#   gpu/metal2webgpu/scan/scan.sh            compare with baseline.tsv: exit 1 if a kind of refusal has grown (a few minutes)
#   gpu/metal2webgpu/scan/scan.sh --update   write baseline.tsv
#   gpu/metal2webgpu/scan/scan.sh --functions FILE   also each function's result and a hash of its WGSL (local only)
# Needs cargo, node; another macOS build has other libraries, so other counts (the baseline's is in its first line).
set -euo pipefail
R=$(cd "$(dirname "$0")/../../.." && pwd); HERE=$R/gpu/metal2webgpu/scan; N=${NODE:-$(command -v node || echo "$HOME/.nvm/versions/node/v24.22.1/bin/node")}
T=$(mktemp -d "${TMPDIR:-/tmp}/scan.XXXXXX"); trap 'rm -rf "${T:?}"' EXIT
"$R/gpu/metal2webgpu/airwgsl-js/source.sh" "$T/tree" > /dev/null; A=$T/tree/third_party/AirWgsl
cp "$HERE/scan.rs" "$A/patched/examples/"
(cd "$A/patched" && CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-$T/target} AIRWGSL_INTRINSICS=$A/intrinsics.toml cargo build -q --release --example scan)
{ find /System/Library /System/iOSSupport/System/Library /usr/lib -name '*.metallib' 2>/dev/null || true; } | sort > "$T/libs.txt"   # (directories it may not read)
"$N" "$HERE/hostcaps.ts" 2>/dev/null > "$T/caps.json"
AW_FEATURES=$("$N" -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).features.join(","))' "$T/caps.json")
AW_WGSL=$("$N" -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).wgsl_language_features.join(","))' "$T/caps.json")
export AW_FEATURES AW_WGSL
F=; [ "${1:-}" = --functions ] && F=$2
"${CARGO_TARGET_DIR:-$T/target}/release/examples/scan" "$T/libs.txt" "$T/out.tsv" "${JOBS:-4}" ${F:+"$F"}
{ echo "# macOS $(sw_vers -productVersion) ($(sw_vers -buildVersion)), $(wc -l < "$T/libs.txt" | tr -d ' ') metallibs; kind, result, functions"; tail -n +2 "$T/out.tsv" | cut -f1-3; } > "$T/new.tsv"
if [ "${1:-}" = --update ]; then cp "$T/new.tsv" "$HERE/baseline.tsv"; fi
python3 - "$HERE/baseline.tsv" "$T/new.tsv" <<'PY'
import sys
load = lambda f: {tuple(l.split('\t')[:2]): int(l.split('\t')[2]) for l in open(f) if l[0] != '#'}
a, b = load(sys.argv[1]), load(sys.argv[2]); st = ('vertex', 'fragment', 'kernel'); bad = 0
for n, d in (('baseline', a), ('now', b)):
    t = sum(v for (k, w), v in d.items() if k in st); print(f"{n}: {sum(v for (k, w), v in d.items() if k in st and w == 'ok')} of {t} stage functions translate")
for k in sorted(set(a) | set(b)):
    x, y = a.get(k, 0), b.get(k, 0)
    if x != y:
        grew = y > x and k[1] != 'ok'; bad += grew
        print(f"  {x:6d} -> {y:6d}  {k[0]}: {k[1]}{'   GREW' if grew else ''}")
first = [open(f).readline() for f in sys.argv[1:3]]
if first[0] != first[1]: print('another macOS than the baseline\'s: counts are not comparable\n ', first[0], ' ', first[1]); sys.exit(0)
sys.exit(1 if bad else 0)
PY
