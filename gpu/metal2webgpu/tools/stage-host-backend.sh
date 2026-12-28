#!/bin/bash
# SPDX-License-Identifier: MIT
# The XnuCpuMetal bundle with the host-GPU backend (gpu/metal2webgpu/guest:
# libxnu_m2v.dylib encoding for host/gpu.ts instead of metal2vulkan + lavapipe)
# onto a never-booted disk image (as tools/xnu-gpu/stage.sh does for the CPU
# bundle), plus optional extra files into /usr/local/bin.
#   gpu/metal2webgpu/tools/stage-host-backend.sh IMG [FILE...]
# Needs the plugin built once (tools/xnu-gpu/build.sh: dist/XnuCpuMetal.bundle).
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../../.." && pwd)"
DIST="$REPO/work/xnulinux/gpu/xnu-cpu-metal/dist/XnuCpuMetal.bundle"
IMG=$1; shift
[ -d "$DIST" ] || { echo "stage-host-backend: build the plugin first (tools/xnu-gpu/build.sh)" >&2; exit 1; }
ST=$(mktemp -d); MNT=/tmp/xnu-wasm-stage-gfx
trap 'rm -rf "$ST"; hdiutil detach "$MNT" -quiet 2>/dev/null || true' EXIT
mkdir -p "$ST/XnuCpuMetal.bundle/Contents/Frameworks"
cp -R "$DIST/Contents/Info.plist" "$DIST/Contents/MacOS" "$DIST/Contents/Resources" "$ST/XnuCpuMetal.bundle/Contents/" 2>/dev/null || true
B="$ST/XnuCpuMetal.bundle"
clang -arch arm64 -dynamiclib -O2 -install_name @rpath/libxnu_m2v.dylib -Wl,-fixup_chains -framework IOKit -lobjc \
  -o "$B/Contents/Frameworks/libxnu_m2v.dylib" "$REPO/gpu/metal2webgpu/guest/m2w_guest.c"
python3 "$REPO/tools/xnu-gpu/relabel-arm64e.py" "$B/Contents/MacOS/XnuCpuMetal" "$B/Contents/Frameworks/libxnu_m2v.dylib" "$@" >/dev/null
for f in "$B/Contents/Frameworks/libxnu_m2v.dylib" "$B/Contents/MacOS/XnuCpuMetal" "$B" "$@"; do codesign -s - --force "$f" 2>/dev/null; done
mkdir -p "$MNT"
hdiutil attach -imagekey diskimage-class=CRawDiskImage -nobrowse -noverify -noautofsck -mountpoint "$MNT" "$IMG" >/dev/null
mkdir -p "$MNT/Library/GPUBundles" "$MNT/usr/local/bin"
rm -rf "$MNT/Library/GPUBundles/XnuCpuMetal.bundle"
cp -R "$B" "$MNT/Library/GPUBundles/"
for f in "$@"; do cp "$f" "$MNT/usr/local/bin/"; done
# QuartzCore draws with one generic 4 MB fragment function until a specialized pipeline is there: minutes of compiling
# on WebGPU for a stopgap. Its own switch (QuartzCore init_debug reads it with getenv) turns that off.
WS="$MNT/System/Library/LaunchDaemons/com.apple.WindowServer.plist"
if [ -f "$WS" ]; then
	/usr/libexec/PlistBuddy -c 'Add :EnvironmentVariables dict' "$WS" 2>/dev/null || true
	/usr/libexec/PlistBuddy -c 'Delete :EnvironmentVariables:CA_DISABLE_GENERIC_SHADERS' "$WS" 2>/dev/null || true
	/usr/libexec/PlistBuddy -c 'Add :EnvironmentVariables:CA_DISABLE_GENERIC_SHADERS string 1' "$WS"
fi
hdiutil detach "$MNT" -quiet
node "$REPO/tools/xnu-node/hfs-rootown.ts" "$IMG" --from "$(id -u):$(id -g)" | tail -1
echo "stage-host-backend: $IMG: XnuCpuMetal.bundle (host GPU backend)"
