#!/bin/bash
# Entitlement objects and strings in a single-user guest, against this Mac:
# tools/xnu-ent/guest-test.sh KERNEL.wasm OUTDIR [BOOTARGS]
# OUTDIR: guest.log, out.txt (the probes' lines). One clone of
# work/macos-full-gpu.img (ENT_IMAGE), deleted at the end.
set -euo pipefail
R=$(cd "$(dirname "$0")/../.." && pwd); K=$1; O=$2; X=${3:-}
N=${NODE:-$HOME/.nvm/versions/node/v24.22.1/bin/node}; IMG=${ENT_IMAGE:-$R/work/macos-full-gpu.img}
[ "$(df -g "$R/work" | awk 'NR==2 {print $4}')" -ge 5 ] || { echo "less than 5 GiB free"; exit 1; }
mkdir -p "$O"; rm -rf "$O/inj"; B=$O/inj/usr/local/bin; mkdir -p "$B"
python3 "$R/tools/xnu-ent/mkcases.py" "$O" /System/Library/PrivateFrameworks/SkyLight.framework/Resources/WindowServer /usr/libexec/opendirectoryd \
  /usr/sbin/securityd /System/Library/CoreServices/loginwindow.app/Contents/MacOS/loginwindow /usr/libexec/configd /usr/bin/hidutil /usr/libexec/diskarbitrationd /bin/ls
cp "$O"/bad/ent-* "$B/"; cp "$O/queries.txt" "$B/ent-queries.txt"
clang -arch arm64e -O1 -o "$B/entprobe" "$R/tests/darwin/probes/entprobe.c"; codesign -s - -f "$B/entprobe" 2>/dev/null
clang -arch arm64e -O1 -o "$B/hidprobe" "$R/tests/darwin/probes/hidprobe.c" -framework IOKit -framework CoreFoundation
cp "$B/hidprobe" "$B/hidprobe-plain"; codesign -s - -f "$B/hidprobe-plain" 2>/dev/null
codesign -s - -f --entitlements "$R/tests/darwin/probes/hidprobe.entitlements" "$B/hidprobe" 2>/dev/null
{ echo "mount -uw /"; echo "rm -f /tmp/inject.b64"
  (cd "$O/inj" && COPYFILE_DISABLE=1 tar -czf - --no-mac-metadata usr | base64 -b 72 | sed 's|^|echo |; s|$| >> /tmp/inject.b64|')
  echo "base64 -D -i /tmp/inject.b64 | tar -xzf - -C / && echo injected"
  echo "/usr/local/bin/hidprobe open | sed 's/^/ENTITLED /'"
  echo "/usr/local/bin/hidprobe-plain open | sed 's/^/PLAIN /'"
  echo "/usr/local/bin/entprobe < /usr/local/bin/ent-queries.txt > /tmp/ent.out; gzip -c /tmp/ent.out | base64 -b 72 | sed 's/^/ENTOUT /'"
  echo "echo ent-all-'done'"; } > "$O/in.txt"
D=$R/work/ent-$$.img; trap 'rm -f "$D"' EXIT; cp -c "$IMG" "$D"
XNU_DRAM_MIB=2048 XNU_TIMEOUT=900 XNU_BOOTARGS="-s wasm_entitlements_trace=1 $X" "$N" "$R/tools/xnu-node/run.ts" "$K" --boot --disk "$D" --input "$O/in.txt" > "$O/guest.log" 2>&1 &
P=$!; while kill -0 $P 2>/dev/null && ! grep -aq "^ent-all-done" "$O/guest.log"; do sleep 2; done; sleep 2; kill $P 2>/dev/null || true; wait $P 2>/dev/null || true
tr -d '\r' < "$O/guest.log" | grep -a "^ENTOUT " | sed 's/^ENTOUT //' | base64 -D 2>/dev/null | gunzip > "$O/out.txt" 2>/dev/null || echo "guest output damaged"
tr -d '\r' < "$O/guest.log" | grep -aE "(ENTITLED|PLAIN) hidprobe: IOServiceOpen|panic|entitlements ignored|stub:" | sort | uniq -c
python3 "$R/tools/xnu-ent/compare.py" "$O/expect.json" "$O/out.txt" || true
