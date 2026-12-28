#!/bin/bash
# Run tests/darwin/probes/isaprobe in a single-user guest boot and compare
# it with this Mac (the reference), class by class (an MD5 per class).
#   tools/xnu-isa/guest-probe.sh KERNEL.wasm [CLASS...]
# Without classes: the list of classes whose output differs. With classes:
# the differing lines of those (mac | guest).
set -euo pipefail
R=$(cd "$(dirname "$0")/../.." && pwd); K=$1; shift
S=${ISA_KEEP:-$(mktemp -d "${TMPDIR:-/tmp}/isaprobe.XXXXXX")}; mkdir -p "$S"; [ -n "${ISA_KEEP:-}" ] || trap 'rm -rf "$S"' EXIT
N=${NODE:-$HOME/.nvm/versions/node/v24.22.1/bin/node}
clang -arch arm64e -O1 -mcpu=apple-m4 -Xclang -target-feature -Xclang +cssc -o "$S/isaprobe" "$R/tests/darwin/probes/isaprobe.c"
strip "$S/isaprobe"; codesign -s - -f "$S/isaprobe" 2>/dev/null
mkdir -p "$S/inj/usr/local/bin"; cp "$S/isaprobe" "$S/inj/usr/local/bin/"
cat > "$S/inj/usr/local/bin/isadig" <<'PL'
#!/usr/bin/perl
use Digest::MD5 qw(md5_hex);
my %h; while (<STDIN>) { my ($n) = split; $h{$n} .= $_; }
print "D $_ ", md5_hex($h{$_}), "\n" for sort keys %h;
PL
chmod +x "$S/inj/usr/local/bin/isadig"
"$S/isaprobe" | perl "$S/inj/usr/local/bin/isadig" > "$S/mac.dig"
{
	printf '%s\n' "mount -uw /"
	(cd "$S/inj" && tar -czf - usr | base64 -b 72 | sed "s|^|echo |; s|\$| >> /tmp/inject.b64|")
	printf '%s\n' "base64 -D -i /tmp/inject.b64 | tar -xzf - -C / && echo injected"
	if [ $# -eq 0 ]; then
		printf '%s\n' "/usr/local/bin/isaprobe | /usr/local/bin/isadig"
	else
		for c in "$@"; do printf '%s\n' "/usr/local/bin/isaprobe $c | sed 's/^/L /'"; done
	fi
	printf '%s\n' "sysctl hw.optional.arm | sed 's/^/O /'"
} > "$S/in.txt"
cp -c "$R/work/macos-cli.img" "$S/disk.img"
XNU_TIMEOUT=${XNU_TIMEOUT:-1200} XNU_BOOTARGS=-s "$N" "$R/tools/xnu-node/run.ts" "$K" --boot --disk "$S/disk.img" --input "$S/in.txt" > "$S/guest.log" 2>&1 || true
grep -a "illegal instruction\|crash:" "$S/guest.log" | sort | uniq -c | head -20 || true
tr -d '\r' < "$S/guest.log" | grep -a "^O " | sed 's/^O //' > "${ISA_SYSCTL_OUT:-/dev/null}" || true
if [ $# -eq 0 ]; then
	tr -d '\r' < "$S/guest.log" | grep -a "^D " > "$S/guest.dig" || true
	echo "classes: mac $(wc -l < "$S/mac.dig"), guest $(wc -l < "$S/guest.dig")"
	awk 'NR == FNR { g[$2] = $3; next } { if (!($2 in g)) print "MISSING", $2; else if (g[$2] != $3) print "DIFF", $2 }' "$S/guest.dig" "$S/mac.dig"
else
	tr -d '\r' < "$S/guest.log" | grep -a "^L " | sed 's/^L //' > "$S/guest.txt" || true
	for c in "$@"; do "$S/isaprobe" "$c"; done > "$S/mac.txt"
	diff "$S/mac.txt" "$S/guest.txt" | head -${ISA_DIFF_LINES:-60} || true
fi
