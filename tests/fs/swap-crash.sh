#!/bin/bash
# RENAME_SWAP across an unclean stop (patches/hfs/0001): on one clone, swap pairs of files and directories, SIGKILL the machine,
# boot again (the journal is replayed), check every pair, repeat; at the end fsck on this Mac. macOS, Node 24 (NODE).
#   tests/fs/swap-crash.sh BUILD_DIR [KERNEL [ROUNDS [IMAGE]]]      (xnu.wasm, 3, work/macos-cli.img, cloned)
set -u
R0=$(cd "$(dirname "$0")/../.." && pwd); B=$1 K=${2:-xnu.wasm} R=${3:-3} IMG=${4:-$R0/work/macos-cli.img}; NODE=${NODE:-$HOME/.nvm/versions/node/v24.22.1/bin/node}
T=$(mktemp -d "${TMPDIR:-/tmp}/swap-crash.XXXXXX"); S=$T; trap 'rm -rf "$T"' EXIT; mkdir -p $T/i/usr/local/bin; cc -arch arm64e -w -o $T/i/usr/local/bin/swapstress "$R0/tests/darwin/probes/swapstress.c" || exit 2
pre() { echo 'mount -uw /'; if [ "$1" = 1 ]; then echo 'rm -f /tmp/a.b64'; tar --no-mac-metadata -czf - -C $T/i usr | base64 -b 72 | sed 's|^|echo |; s|$| >> /tmp/a.b64|'; echo 'base64 -D -i /tmp/a.b64 | tar -xzf - -C / && echo injected'; fi; }
boot() { XNU_TIMEOUT=$2 XNU_DRAM_MIB=1024 XNU_BOOTARGS=-s KWEMU_WASM=$B/$([ "$K" = xnu32.wasm ] && echo kwemu32.wasm || echo kwemu.wasm) exec "$NODE" $R0/tools/xnu-node/run.ts $B/$K --boot --disk $T/d.img --input $1; }
cp -c "$IMG" $T/d.img || exit 2; fail=0
for r in $(seq 1 $R); do
  { pre $([ $r = 1 ] && echo 1 || echo 0); [ $r -gt 1 ] && echo '/usr/local/bin/swapstress check /private/sw'; [ $r -gt 1 ] && echo 'rm -rf /private/sw'; echo '/usr/local/bin/swapstress run /private/sw'; } > $T/in
  boot $T/in 200 > $S/crash-$r.log 2>&1 & pid=$!
  n=$((1 + RANDOM % 4)); for i in $(seq 1 400); do [ $(tr -d '\r' < $S/crash-$r.log 2>/dev/null | grep -a -c '^SW swaps') -ge $n ] && break; kill -0 $pid 2>/dev/null || break; sleep 0.3; done; sleep 0.$((RANDOM % 9))
  kill -9 $pid; wait $pid 2>/dev/null
  if [ $r -gt 1 ]; then tr -d '\r' < $S/crash-$r.log | grep -a -q '^SW check: .* 0 bad' || fail=1; fi; tr -d '\r' < $S/crash-$r.log | grep -a -q 'panic(' && fail=1
  echo "round $r: killed after $(tr -d '\r' < $S/crash-$r.log | grep -a '^SW swaps' | tail -1); this boot's check: $(tr -d '\r' < $S/crash-$r.log | grep -a -E '^SW (check|bad|left|right|/)|appears|corrupt|SW swap failed|replay|panic\(' | paste -sd';' - | cut -c1-240)"
done
{ pre 0; echo '/usr/local/bin/swapstress check /private/sw'; echo 'sync; mount -ur /; echo CR-END'; } > $T/in; boot $T/in 40 > $S/crash-end.log 2>&1 & pid=$!; for i in $(seq 1 120); do tr -d '\r' < $S/crash-end.log | grep -a -q '^CR-END' && break; kill -0 $pid 2>/dev/null || break; sleep 0.3; done; sleep 1; kill $pid 2>/dev/null; wait $pid 2>/dev/null; echo "last boot: $(tr -d '\r' < $S/crash-end.log | grep -a -E '^SW|panic\(' | paste -sd';' -)"
D=$(hdiutil attach -nomount -readonly -imagekey diskimage-class=CRawDiskImage $T/d.img | awk '/Apple_HFS|HFS/ {print $1}' | tail -1); [ -n "$D" ] || D=$(hdiutil attach -nomount -readonly -imagekey diskimage-class=CRawDiskImage $T/d.img | awk 'NR==1 {print $1}')
echo "host fsck of $D:"; fsck_hfs -fn $D 2>&1 | tee $T/fsck | tail -3; grep -q 'appears to be OK' $T/fsck || fail=1; tr -d '\r' < $S/crash-end.log | grep -a -q '^SW check: .* 0 bad' || fail=1; hdiutil detach -quiet "${D%s[0-9]*}"
[ $fail = 0 ] && echo PASS || { echo FAIL; exit 1; }
