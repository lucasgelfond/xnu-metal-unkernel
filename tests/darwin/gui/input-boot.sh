#!/bin/bash
# Does the host's input reach WindowServer? One multi-user boot on a clone of IMG:
#   tests/darwin/gui/input-boot.sh BUILD_DIR IMG OUTDIR
# Reads who holds the HID event service (IOUserClientCreator) and how many events
# the kernel queued for it (EnqueueEventCount) before and after injecting a pointer
# path, three keys, a click and a wheel notch; `hidutil list`; WindowServer's
# launchd state; the display before and after. INPUT_HOST=DIR: run.mjs and host/
# from a private copy (the fiber-stats hook), e.g. with XNU_FIBER_STATS=30.
# The guest is kept awake (caffeinate; pmset did not change the settings): powerd's defaults put it to sleep after a
# minute idle, and the port has no sleep (a boot on 2026-11-30 trapped in ml_arm_sleep).
# INPUT_WAIT (420): guest seconds before the first look. INPUT_MIN_GIB (6).
set -euo pipefail
R=$(cd "$(dirname "$0")/../../.." && pwd); K=$1; IMG=$2; O=$3; T=${INPUT_HOST:-$R}
N=${NODE:-$HOME/.nvm/versions/node/v24.22.1/bin/node}; free() { df -g "$R" | awk 'NR==2 {print $4}'; }
[ "$(free)" -ge "${INPUT_MIN_GIB:-6}" ] || { echo "input-boot: $(free) GiB free"; exit 2; }
for f in "$K/xnu.wasm" "$K/kwemu.wasm" "$IMG" "$T/tools/xnu-node/run.ts"; do [ -f "$f" ] || { echo "input-boot: no $f"; exit 2; }; done
python3 "$R/tools/xnu-link/kwemu_layout.py" "$K/xnu.wasm" "$K/kwemu.wasm" || exit 2
rm -rf "$O"; mkdir -p "$O"
cat > "$O/in.txt" <<IN
set +H; echo hi-start
pmset -a sleep 0 displaysleep 0 disksleep 0; (caffeinate -dimsu &); sleep 1; pmset -g custom | grep -iE " sleep|displaysleep" | sed 's/^/PM /'; echo hi-awake
sleep ${INPUT_WAIT:-420}; ps axo pid,stat,time,comm > /tmp/p1; grep -E "WindowServer|loginwindow|SecurityA" /tmp/p1; echo hi-ps1
ioreg -r -c IOHIDEventServiceUserClient -l -w0 > /tmp/u1; grep -oE '"IOUserClientCreator" = "[^"]*"|"EnqueueEventCount"=[0-9]*' /tmp/u1 | sed 's/^/U1 /'; echo hi-u1
hidutil list > /tmp/hl 2>&1 &
sleep 60; kill %1 2>/dev/null; grep -i host /tmp/hl | cut -c1-150 | sed 's/^/HL /'; wc -l /tmp/hl; echo hi-hl
echo hi-"go"; sleep 90; echo hi-after
ioreg -r -c IOHIDEventServiceUserClient -l -w0 > /tmp/u2; grep -oE '"IOUserClientCreator" = "[^"]*"|"EnqueueEventCount"=[0-9]*' /tmp/u2 | sed 's/^/U2 /'; echo hi-u2
launchctl print system/com.apple.WindowServer > /tmp/w; grep -E "runs =|last exit" /tmp/w | sed 's/^/WS /'; echo hi-ws
ps axo pid,stat,time,comm > /tmp/p2; grep -E "WindowServer|loginwindow|SecurityA" /tmp/p2; echo hi-end
echo end-of-script
IN
{ echo "wait 3000"; for i in $(seq 0 39); do echo "3 0 0 $((100 + i * 12)) $((100 + i * 10))"; echo "wait 60"; done
  echo "wait 2000"; echo "3 0 0 700 500"; echo "wait 500"
  for c in 4 5 6; do echo "1 0 $c 0 0"; echo "wait 100"; echo "2 0 $c 0 0"; echo "wait 100"; done
  echo "4 0 0 0 0"; echo "wait 200"; echo "5 0 0 0 0"; echo "wait 500"; echo "6 0 0 0 100"; } > "$O/events.txt"
D=$R/work/input-$$.img; trap 'rm -f "$D"' EXIT; cp -c "$IMG" "$D"
XNU_INPUT_EVENTS="$O/events.txt" XNU_INPUT_ON=hi-go XNU_FB="$O/fb.png" XNU_FB_MS=5000 XNU_DRAM_MIB=${XNU_DRAM_MIB:-2048} XNU_TIMEOUT=${XNU_TIMEOUT:-2100} \
  "$N" "$T/tools/xnu-node/run.ts" "$K/xnu.wasm" --boot --disk "$D" --input "$O/in.txt" > "$O/boot.log" 2>&1 &
P=$!; st=0
while kill -0 $P 2>/dev/null && ! grep -aq "^end-of-script" "$O/boot.log"; do
  sleep 4; [ "$(free)" -ge 4 ] || { echo "input-boot: STOP, $(free) GiB free"; break; }
  if [ $st = 0 ] && grep -aq "^hi-hl" "$O/boot.log"; then cp "$O/fb.png" "$O/before.png"; st=1; fi
  if [ $st = 1 ] && grep -aq "^hi-after" "$O/boot.log"; then sleep 6; cp "$O/fb.png" "$O/after.png"; st=2; fi
done
sleep 8; kill $P 2>/dev/null || true; wait $P 2>/dev/null || true
python3 -I "$R/tests/darwin/gui/input-report.py" "$O"
