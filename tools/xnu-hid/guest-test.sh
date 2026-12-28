#!/bin/bash
# Keyboard and pointer through Apple's HID stack in a single-user boot:
# tests/darwin/probes/hidprobe hosts its own IOHIDEventSystem in the guest and
# prints the events the host's records (run.mjs XNU_INPUT_EVENTS) become.
#   tools/xnu-hid/guest-test.sh KERNEL.wasm [IMAGE]   (IMAGE: default work/macos-full-gpu.img, cloned)
# Prints the probe's lines; HID_KEEP=DIR keeps the run's files; HID_PRE="cmd;cmd" runs
# commands before the probe (their output is in the log).
set -euo pipefail
R=$(cd "$(dirname "$0")/../.." && pwd); K=$1; IMG=${2:-$R/work/macos-full-gpu.img}
S=${HID_KEEP:-$(mktemp -d "${TMPDIR:-/tmp}/hidtest.XXXXXX")}; mkdir -p "$S"; [ -n "${HID_KEEP:-}" ] || trap 'rm -rf "$S"' EXIT
N=${NODE:-$HOME/.nvm/versions/node/v24.22.1/bin/node}
mkdir -p "$S/inj/usr/local/bin"
clang -arch arm64e -O1 -o "$S/inj/usr/local/bin/hidprobe" "$R/tests/darwin/probes/hidprobe.c" -framework IOKit -framework CoreFoundation
codesign -s - -f --entitlements "$R/tests/darwin/probes/hidprobe.entitlements" "$S/inj/usr/local/bin/hidprobe"
{
	printf '%s\n' "mount -uw /"
	(cd "$S/inj" && tar -czf - usr | base64 -b 72 | sed "s|^|echo |; s|\$| >> /tmp/inject.b64|")
	printf '%s\n' "base64 -D -i /tmp/inject.b64 | tar -xzf - -C / && echo injected"
	[ -n "${HID_PRE:-}" ] && printf '%s\n' "$HID_PRE" | tr ';' '\n'
	printf '%s\n' "/usr/local/bin/hidprobe ${HID_SECS:-40}"
} > "$S/in.txt"
# a, shift-a, a pointer path, a left click, a wheel notch down, a right click
cat > "$S/events.txt" <<'EV'
1 0 4 0 0
2 0 4 0 0
wait 200
1 0 225 0 0
1 0 4 0 0
2 0 4 0 0
2 0 225 0 0
wait 200
3 0 0 100 100
3 0 0 512 384
3 0 0 1000 700
wait 200
4 0 0 0 0
5 0 0 0 0
wait 200
6 0 0 0 100
wait 200
4 0 1 0 0
5 0 1 0 0
EV
df -h "$R/work" | awk 'NR == 2 { gsub("Gi", "", $4); if ($4 + 0 < 4) { print "guest-test: less than 4 GiB free"; exit 1 } }'
cp -c "$IMG" "$S/disk.img"
XNU_INPUT_EVENTS="$S/events.txt" XNU_INPUT_ON="hidprobe: ready" XNU_TIMEOUT=${XNU_TIMEOUT:-900} XNU_DRAM_MIB=${XNU_DRAM_MIB:-2048} \
  XNU_BOOTARGS="-s ${HID_BOOTARGS:-}" "$N" "$R/tools/xnu-node/run.ts" "$K" --boot --disk "$S/disk.img" --input "$S/in.txt" > "$S/guest.log" 2>&1 || true
rm -f "$S/disk.img"
tr -d '\r' < "$S/guest.log" | grep -a "hidprobe\|xnu-wasm: HID\|IOHID\|panic\|crash:" | grep -v "^/usr/local/bin/hidprobe\|echo " | head -${HID_LINES:-80}
