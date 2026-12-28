# quick-workload.sh: the guest side of tools/bench/quick.ts. quick.ts sends this file to the single-user shell
# one line at a time (run.mjs --input), so each line is one command. Every phase runs 4 workers at once (one per CPU)
# between QB:BEGIN and QB:END markers; bash's `time` gives the guest-side wall time (QT real user sys).
# Only binaries of the image are used (the root is read-only: no files, pipes only).
TIMEFORMAT='QT %R %U %S'
# launch: many short-lived processes through dyld (plutil, sw_vers, defaults, id, uname, expr; not launchctl: it makes the single-user launchd assert and the kernel panic)
wl() { for i in $(seq 1 26); do plutil -p /System/Library/LaunchDaemons/com.apple.logd.plist >/dev/null; sw_vers >/dev/null; defaults read /Library/Preferences/com.apple.loginwindow >/dev/null 2>&1; id >/dev/null; uname -a >/dev/null; expr $i + 1 >/dev/null; done; }
# memory copy: perl string copies and in-place edits of big buffers, sort moving many lines, dd/cat through the kernel's copyin/copyout
wm() { perl -e '$s="abcdefgh" x 131072; $n=0; for(1..2000){$t=$s; $t.=$s; substr($t,3,1)="X"; $n+=length($t)} print $n,"\n"' >/dev/null; seq 1 600000 | sort -n | tail -1 >/dev/null; dd if=/dev/zero bs=1m count=1500 2>/dev/null | cat >/dev/null; }
# concurrent syscalls: directory walks, stat storms, ps (sysctl), many small opens
ws() { for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14; do find /System/Library/Frameworks -maxdepth 3 >/dev/null 2>&1; ls -laR /usr/lib >/dev/null 2>&1; ps ax >/dev/null; find /usr/bin /bin /sbin -type f -exec ls -d {} + >/dev/null; done; }
# long-running user code (the JIT): interpreter loops and compression
wk() { awk 'BEGIN { for (i = 0; i < 2100000; i++) { a[i % 1000] += i * 3 } print a[7] }' >/dev/null; seq 1 200000 | bzip2 -c | wc -c >/dev/null; perl -e '$x=0; for(1..2100000){ $x=($x*31+$_)%1000003 } print $x,"\n"' >/dev/null; }
echo QB:READY
echo QB:BEGIN:launch
time { wl & wl & wl & wl & wait; }
echo QB:END:launch
echo QB:BEGIN:memcpy
time { wm & wm & wm & wm & wait; }
echo QB:END:memcpy
echo QB:BEGIN:syscalls
time { ws & ws & ws & ws & wait; }
echo QB:END:syscalls
echo QB:BEGIN:compute
time { wk & wk & wk & wk & wait; }
echo QB:END:compute
echo QB:DONE
