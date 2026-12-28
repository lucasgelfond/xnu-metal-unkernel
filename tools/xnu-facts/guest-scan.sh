#!/bin/bash
# Machine facts of this Mac vs the guest: sysctl -a, the IORegistry (classes,
# first-instance properties, IOService paths), plus the kernel's
# "xnu-wasm: unimpl:" lines of the boot (port/bsd-wasm/wasm_unimpl.c), into a
# report of what daemons may find missing or different.
#   tools/xnu-facts/guest-scan.sh KERNEL.wasm [OUT_DIR]
# OUT_DIR (default work/facts): mac.facts, guest.facts, guest.log, report.txt
# (collect.pl scrubs serial numbers, UUIDs, addresses and names; the files still describe
# this Mac: keep them local).
# Single-user boot on a clone of work/macos-cli.img (XNU_MACOS_IMG), ~10 s.
set -euo pipefail
R=$(cd "$(dirname "$0")/../.." && pwd); K=$1; O=${2:-$R/work/facts}
N=${NODE:-$HOME/.nvm/versions/node/v24.22.1/bin/node}
IMG=${XNU_MACOS_IMG:-$R/work/macos-cli.img}
mkdir -p "$O"; S=$(mktemp -d "${TMPDIR:-/tmp}/facts.XXXXXX"); trap 'rm -rf "$S"' EXIT
mkdir -p "$S/inj/usr/local/bin"; cp "$R/tools/xnu-facts/collect.pl" "$S/inj/usr/local/bin/xnu-facts"
perl "$R/tools/xnu-facts/collect.pl" > "$O/mac.facts"
{
	echo "mount -uw /"
	echo "rm -f /tmp/inject.b64"
	(cd "$S/inj" && tar -czf - --no-mac-metadata usr | base64 -b 72 | sed "s|^|echo |; s|\$| >> /tmp/inject.b64|")
	echo "base64 -D -i /tmp/inject.b64 | tar -xzf - -C / && echo injected"
	echo "perl /usr/local/bin/xnu-facts"
} > "$S/in.txt"
cp -c "$IMG" "$S/disk.img"
XNU_TIMEOUT=${XNU_TIMEOUT:-300} XNU_BOOTARGS="-s ${XNU_BOOTARGS:-}" "$N" "$R/tools/xnu-node/run.ts" "$K" --boot --disk "$S/disk.img" --input "$S/in.txt" > "$O/guest.log" 2>&1 || true
tr -d '\r' < "$O/guest.log" | grep -a '^F ' > "$O/guest.facts" || true
grep -q '^F END' "$O/guest.facts" || echo "guest-scan: the guest's facts are incomplete (see $O/guest.log)" >&2
python3 "$R/tools/xnu-facts/report.py" "$O/mac.facts" "$O/guest.facts" "$O/guest.log" > "$O/report.txt"
echo "report: $O/report.txt ($(wc -l < "$O/report.txt") lines)"
head -40 "$O/report.txt"
