#!/bin/bash
# xnu-wasm: put dist/XnuCpuMetal.bundle (arm64) on a disk image as arm64e:
# relabel (kwemu runs PAC as NOPs), ad-hoc re-sign, copy into
# /Library/GPUBundles (+ optional extra files into /usr/local/bin), root owners.
#   xnu-wasm-stage.sh IMG [FILE...]
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"; ROOT="$REPO/work/xnulinux/gpu/xnu-cpu-metal"
IMG=$1; shift
ST=$(mktemp -d); trap 'rm -rf "$ST"; hdiutil detach /tmp/xnu-wasm-stage -quiet 2>/dev/null || true' EXIT
cp -R "$ROOT/dist/XnuCpuMetal.bundle" "$ST/"
B="$ST/XnuCpuMetal.bundle"
python3 "$REPO/tools/xnu-gpu/relabel-arm64e.py" "$B/Contents/MacOS/XnuCpuMetal" "$B"/Contents/Frameworks/*.dylib "$@" >/dev/null
for f in "$B"/Contents/Frameworks/*.dylib "$B/Contents/MacOS/XnuCpuMetal" "$B" "$@"; do codesign -s - --force "$f" 2>/dev/null; done
mkdir -p /tmp/xnu-wasm-stage
hdiutil attach -imagekey diskimage-class=CRawDiskImage -nobrowse -noverify -noautofsck -mountpoint /tmp/xnu-wasm-stage "$IMG" >/dev/null
mkdir -p /tmp/xnu-wasm-stage/Library/GPUBundles /tmp/xnu-wasm-stage/usr/local/bin
rm -rf /tmp/xnu-wasm-stage/Library/GPUBundles/XnuCpuMetal.bundle
cp -R "$B" /tmp/xnu-wasm-stage/Library/GPUBundles/
for f in "$@"; do cp "$f" /tmp/xnu-wasm-stage/usr/local/bin/; done
hdiutil detach /tmp/xnu-wasm-stage -quiet
node "$REPO/tools/xnu-node/hfs-rootown.ts" "$IMG" --from "$(id -u):$(id -g)" | tail -1
