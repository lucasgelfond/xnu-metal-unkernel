#!/bin/bash
# Make the disk image xnu-metal-unkernel boots, from this Mac's own macOS, in one command:
#
#   curl -fsSL <site>/make-disk.sh | bash
#
# It runs as you: no administrator password, no Full Disk Access. System files
# are readable by every user (SIP protects writing them, not reading them).
# It copies the system pieces programs need (dyld and its shared cache,
# launchd, the command-line tools, /usr) into a case-sensitive HFS+ image and
# leaves it on the Desktop as "Upload me to <site>.dmg". Opening that file in
# the site reads it locally; nothing leaves this computer.
#
# Status: works (2026-11-29, macOS 26.6.2: cli profile in ~1 min, 2.5 GB
# UDZO; no macOS prompts when run from a terminal that already has access).
# The site inflates it into OPFS (host/udif.ts) and makes the files
# root:wheel (host/hfs-rootown.ts).
#
# Notes:
# - plain cp, not ditto: ditto copies SIP's "restricted" file flag, which only
#   root may set, and fails ("Operation not permitted").
# - the files end up owned by you; the site makes them root's when it imports
#   the image (macOS system files are root:wheel).
# - UDZO (zlib) so the browser can inflate it with its built-in
#   DecompressionStream, no decompressor of ours.
set -euo pipefail
SITE=${XNU_WASM_SITE:-xnu-metal-unkernel}
PROFILE=${1:-cli}                # cli: no frameworks' resources (smaller); full: with them;
                                 # dev: cli + the Command Line Tools (clang, git, python3), if installed
# XNU_WASM_SIZE: the volume size (default 16g, full 40g: it uses about 20, and HFS warns below 3 GiB free ("hfs: set VeryLowDisk" at 24g); cli uses ~7.5 GB). The site
# expands the image to a disk of that size in browser storage.
OUT=${XNU_WASM_OUT:-$HOME/Desktop/Upload me to $SITE.dmg}
CACHE=/System/Volumes/Preboot/Cryptexes/OS/System/Library/dyld

[ "$(uname -s)" = Darwin ] && [ "$(uname -m)" = arm64 ] || { echo "make-disk: needs an Apple silicon Mac" >&2; exit 1; }
ls "$CACHE"/dyld_shared_cache_arm64e >/dev/null || { echo "make-disk: no shared cache at $CACHE" >&2; exit 1; }

# Everything is asked here, before any work (curl | bash: stdin is this
# script, so answers come from the terminal). XNU_WASM_YES=1, a profile
# argument or no terminal: no questions, the defaults.
if [ -z "${1:-}" ] && [ -z "${XNU_WASM_YES:-}" ] && { : </dev/tty; } 2>/dev/null; then
	echo "xnu-metal-unkernel: build a disk image of this Mac's macOS to boot in the browser."
	echo "  1) standard: the command line, network tools, launchd and system daemons"
	if [ -d /Library/Developer/CommandLineTools ]; then
		echo "  2) developer: standard + the Command Line Tools (clang, git, python3)"
	fi
	printf "Which? [1] "; read -r answer </dev/tty || answer=
	case "$answer" in 2) PROFILE=dev ;; *) PROFILE=cli ;; esac
fi
need_gb=$([ "$PROFILE" = dev ] && echo 30 || { [ "$PROFILE" = full ] && echo 46 || echo 20; })   # full: about 20 GB on the volume
free_gb=$(df -g "${TMPDIR:-/tmp}" | awk 'NR==2 {print $4}')
if [ "${free_gb:-0}" -lt "$need_gb" ]; then
	echo "make-disk: needs about $need_gb GB free while it works (has ${free_gb} GB)" >&2; exit 1
fi
if [ -z "${XNU_WASM_YES:-}" ] && { : </dev/tty; } 2>/dev/null; then
	echo "It will write \"$OUT\" (profile $PROFILE; ~3-5 GB; a few minutes; no password needed)."
	printf "Go ahead? [Y/n] "; read -r answer </dev/tty || answer=
	case "$answer" in [nN]*) echo "Nothing done."; exit 0 ;; esac
fi

WORK=$(mktemp -d "${TMPDIR:-/tmp}/xnu-wasm-disk.XXXXXX")
IMG=$WORK/root.sparseimage
cleanup() { [ -n "${MNT:-}" ] && hdiutil detach -quiet "$MNT" 2>/dev/null; rm -rf "$WORK"; }
trap cleanup EXIT

echo "make-disk: $(sw_vers -productName) $(sw_vers -productVersion) ($(sw_vers -buildVersion)), profile $PROFILE"
hdiutil create -quiet -size "${XNU_WASM_SIZE:-$([ "$PROFILE" = full ] && echo 40g || echo 16g)}" -type SPARSE -fs "Case-sensitive Journaled HFS+" -volname xnuroot "$WORK/root"
MNT=$(hdiutil attach -nobrowse -noverify -noautoopen "$IMG" | awk -F'\t' '/Apple_HFS/ {print $NF}')
echo "make-disk: building in $MNT"

copy() {  # copy SRC [DST]: a file or a tree, symlinks kept, errors on single files reported, not fatal
	local src=$1 dst=${2:-$1}
	[ -e "$src" ] || [ -L "$src" ] || { echo "  skip (missing) $src"; return 0; }
	if [ -d "$src" ] && [ ! -L "$src" ]; then
		# trailing slash: BSD cp copies the contents (into an existing dir it would nest src)
		mkdir -p "$MNT$dst"
		cp -R "$src/" "$MNT$dst/" 2>>"$WORK/copy-errors.txt" || true
	else
		mkdir -p "$MNT$(dirname "$dst")"
		cp -R "$src" "$MNT$dst" 2>>"$WORK/copy-errors.txt" || true
	fi
}

mkdir -p "$MNT"/{dev,tmp,private/var/tmp,private/var/empty,private/var/db,private/var/log/com.apple.xpc.launchd,private/var/folders,Library/Preferences,System/Library/dyld,Users,Volumes,cores}
ln -s private/etc "$MNT/etc"; ln -s private/var "$MNT/var"
chmod 1777 "$MNT/tmp" "$MNT/private/var/tmp"

echo "make-disk: dyld shared cache (arm64e)"
for f in "$CACHE"/dyld_shared_cache_arm64e*; do cp "$f" "$MNT/System/Library/dyld/"; done
# the OS cryptex's files outside the shared cache (~9 MB: e.g.
# /usr/lib/libLaunchServicesSupport.dylib, which loginwindow links): dyld looks
# for them under /System/Cryptexes/OS
( cd "${CACHE%/System/Library/dyld}" && find usr System -path System/Library/dyld -prune -o \( -type f -o -type l \) -print 2>/dev/null \
	| tar -c --no-mac-metadata -f - -T - 2>/dev/null | { mkdir -p "$MNT/System/Cryptexes/OS"; tar -x --no-mac-metadata -f - -C "$MNT/System/Cryptexes/OS"; } 2>>"$WORK/copy-errors.txt" ) || true
echo "make-disk: dyld, launchd, command-line tools, /usr"
for p in /sbin /bin /usr/bin /usr/sbin /usr/lib /usr/libexec /usr/share /usr/standalone /private/etc /private/var/db/timezone; do
	copy "$p"
done
# what boot tasks and daemons reach through /System/Library (e.g. /sbin/fsck_hfs
# is a symlink into Filesystems/hfs.fs; LaunchDaemons name CoreServices binaries)
# (crash-loopers: Spotlight = mds's importers, without them "Couldn't initialize
# default schema!" and a brk; Accounts, Services, HIDPlugins: accountsd's
# plug-ins, NSServices, hidd's/WindowServer's HID plug-ins; ~27 MB together)
for p in LaunchDaemons LaunchAgents CoreServices Filesystems Sandbox Security Preferences UserEventPlugins Perl OpenSSL Displays OpenDirectory Keychains Spotlight Accounts Services HIDPlugins; do
	copy "/System/Library/$p"
done
# and every small one (< 4 MiB each, ~60 MiB in all): daemons' plug-ins and
# data, e.g. SystemConfiguration (configd's plug-ins: IPConfiguration's DHCP,
# IPMonitor's DNS), xpc (launchd.plist), FeatureFlags, DirectoryServices
for d in /System/Library/*/; do
	d=${d%/}
	[ -L "$d" ] && continue
	kb=$(du -sk "$d" 2>/dev/null | cut -f1 || true)
	if [ "${kb:-0}" -lt 4096 ] && [ ! -e "$MNT$d" ]; then copy "$d"; fi
done
# framework bundles without their code (that is in the dyld shared cache):
# Info.plists and data daemons look up through their bundle (configuration
# files, sandbox profiles, certificates; no localizations), and the bundles'
# symlinks (Versions/Current, Resources) so the layout resolves. ~100 MiB.
# (*.db, *.mds, *.mdsinfo: Security.framework's prebuilt MDS databases;
# without them securityd aborts at start: "load cssm failed",
# CSSMERR_DL_DATASTORE_DOESNOT_EXIST.)
# (kernelmanagerd: "Could not find KernelManagement.framework for
# configuration file"; the full profile copies the frameworks whole.)
# and the daemons' own executables that live inside frameworks (fseventsd is
# in CoreServices.framework; configd's plug-ins block on it): ~160 MiB
if [ "$PROFILE" != full ]; then
	echo "make-disk: LaunchDaemons' executables inside frameworks"
	for f in /System/Library/LaunchDaemons/*.plist; do
		p=$(plutil -extract Program raw "$f" 2>/dev/null || plutil -extract ProgramArguments.0 raw "$f" 2>/dev/null || true)
		case "$p" in
		/System/Library/Frameworks/*|/System/Library/PrivateFrameworks/*) [ -f "$p" ] && copy "$p" ;;
		esac
	done
	# --- crash-loopers block: frameworks' own executables outside the shared
	# cache: PlugIns bundles (~3 MB; Security's csparser.bundle: without it
	# amfid could not parse a code requirement and crashed on a nil object)
	# and XPC services (~100 MB; e.g. Security's authd.xpc, "Missing
	# executable detected" in launchd's log). Real paths (find does not follow
	# the bundles' symlinks).
	echo "make-disk: frameworks' plug-in and XPC service executables"
	( cd / && find System/Library/Frameworks System/Library/PrivateFrameworks -type f \( -path '*/PlugIns/*.bundle/Contents/MacOS/*' -o -path '*.xpc/Contents/MacOS/*' \) 2>/dev/null \
		| tar -c --no-mac-metadata -f - -T - 2>/dev/null | tar -x --no-mac-metadata -f - -C "$MNT" 2>>"$WORK/copy-errors.txt" ) || true
	# --- end crash-loopers block
fi
if [ "$PROFILE" != full ]; then
	echo "make-disk: framework bundles (data files only)"
	( cd / && find System/Library/Frameworks System/Library/PrivateFrameworks \( -type l -o -type f -size -512k \( -name '*.plist' -o -name '*.strings' -o -name '*.json' -o -name '*.sb' -o -name '*.xml' -o -name '*.conf' -o -name '*.cer' -o -name '*.der' -o -name '*.pem' -o -name '*.db' -o -name '*.mds' -o -name '*.mdsinfo' \) \) ! -path '*.lproj/*' 2>/dev/null \
		| tar -c --no-mac-metadata -f - -T - 2>/dev/null | tar -x --no-mac-metadata -f - -C "$MNT" 2>>"$WORK/copy-errors.txt" ) || true
fi
# Frameworks whose real home is outside /System: /System/Library/PrivateFrameworks/
# MobileDevice.framework is a symlink to /Library/Apple/System/Library/
# PrivateFrameworks/MobileDevice.framework (AirTrafficHost, DeviceLink, Mercury
# likewise: ~25 MB). The symlinks come along above; without what they point at
# AMPDeviceDiscoveryAgent died 19 times a boot ("Library not loaded:
# .../MobileDevice.framework/Versions/A/MobileDevice"). The rule is the
# structure, not the names: every framework symlink whose target lies outside
# /System (the OS cryptex's ones are copied above) gets its target copied, and
# so does that directory's whole framework folder, because the programs there
# name each other by absolute path (/usr/libexec/dtfetchsymbolsd links Mercury).
# scripts/check-disk-deps.py verifies the result: every hard dependency of
# every program the image can start is on it or in the shared cache.
for l in /System/Library/Frameworks/*.framework /System/Library/PrivateFrameworks/*.framework; do
	[ -L "$l" ] || continue
	t=$(cd -P "$l" 2>/dev/null && pwd) || continue
	case "$t" in /System/*) ;; *) copy "$t"; copy "$(dirname "$t")" ;; esac
done
# The local directory (users and groups) opendirectoryd serves: dslocal itself
# is root-only, so rebuild its system part from what dscl shows any user:
# root, daemon, nobody and the _ service accounts, their groups; no passwords,
# no personal accounts (uid >= 500 is left out, also from group memberships).
make_dslocal() {
	local d="$MNT/private/var/db/dslocal/nodes/Default" xml f name id members
	mkdir -p "$d/users" "$d/groups" "$d/config" "$d/aliases" "$d/computers" "$d/networks"
	local sysusers=" "
	while read -r name id; do
		case "$name" in _*) ;; *) [ "$id" -lt 500 ] 2>/dev/null || continue ;; esac
		xml=$(dscl -plist . -read "/Users/$name" UniqueID PrimaryGroupID NFSHomeDirectory UserShell RealName GeneratedUID 2>/dev/null) || continue
		f="$d/users/$name.plist"
		plutil -create xml1 "$f"
		plutil -insert name -json "[\"$name\"]" "$f"
		for kv in uid:UniqueID gid:PrimaryGroupID home:NFSHomeDirectory shell:UserShell realname:RealName generateduid:GeneratedUID; do
			local v; v=$(printf '%s' "$xml" | plutil -extract "dsAttrTypeStandard:${kv#*:}.0" raw -o - - 2>/dev/null) || continue
			plutil -insert "${kv%%:*}" -json "[$(printf '%s' "$v" | plutil -convert json -o - - 2>/dev/null || printf '"%s"' "$v")]" "$f" 2>/dev/null ||
				plutil -insert "${kv%%:*}" -json "[\"$v\"]" "$f"
		done
		sysusers="$sysusers$name "
	done < <(dscl . -list /Users UniqueID)
	while read -r name id; do
		xml=$(dscl -plist . -read "/Groups/$name" PrimaryGroupID GroupMembership GeneratedUID 2>/dev/null) || continue
		f="$d/groups/$name.plist"
		plutil -create xml1 "$f"
		plutil -insert name -json "[\"$name\"]" "$f"
		plutil -insert gid -json "[\"$id\"]" "$f"
		local g; g=$(printf '%s' "$xml" | plutil -extract "dsAttrTypeStandard:GeneratedUID.0" raw -o - - 2>/dev/null) && plutil -insert generateduid -json "[\"$g\"]" "$f"
		members=""
		local i=0 m
		while m=$(printf '%s' "$xml" | plutil -extract "dsAttrTypeStandard:GroupMembership.$i" raw -o - - 2>/dev/null); do
			case "$sysusers" in *" $m "*) members="$members${members:+,}\"$m\"" ;; esac
			i=$((i + 1))
		done
		[ -n "$members" ] && plutil -insert users -json "[$members]" "$f"
	done < <(dscl . -list /Groups PrimaryGroupID)
	chmod -R go-rwx "$MNT/private/var/db/dslocal/nodes/Default"
	echo "make-disk: local directory: $(ls "$d/users" | wc -l | tr -d ' ') system users, $(ls "$d/groups" | wc -l | tr -d ' ') groups"
}
make_dslocal
# /etc/master.passwd is root-only on the host (cp skipped it): getpwuid(0)
# failed ("uid=0" without a name; CFPreferences then finds no home). The
# Copies by paths through a bundle's top-level symlinks (Frameworks,
# Resources, Support -> Versions/Current/...) made real directories, and the
# symlinks could not replace them later: CoreServices.framework/Frameworks
# lacked FSEvents.framework, so dlopen of .../Frameworks/FSEvents.framework/FSEvents
# failed and cfprefsd called a NULL FSEventStreamCreate. Merge them back.
for d in "$MNT"/System/Library/Frameworks/*.framework/* "$MNT"/System/Library/PrivateFrameworks/*.framework/* "$MNT"/System/Library/Frameworks/*.framework/Versions/A/Frameworks/*.framework/*; do
	n=${d##*/}; f=${d%/*}
	if [ -d "$d" ] && [ ! -L "$d" ] && [ "$n" != Versions ] && [ -d "$f/Versions/Current/$n" ]; then
		cp -R "$d/" "$f/Versions/Current/$n/" && rm -rf "$d" && ln -s "Versions/Current/$n" "$d"
	fi
done
# --- crash-loopers block: jobs whose program is not on this disk. launchd
# keeps their Mach ports and event subscriptions, so callers wait forever
# and event providers get ESRCH when they fire (UserEventAgent's alarm plug-in
# aborted, "error on event stream: 3 - No such process", 12 times a boot:
# maild/mobiletimerd/homeenergyd agents subscribe to com.apple.alarm). Moved
# aside, not deleted: <dir>-missing. (LaunchDaemons: the networking block below.)
for dir in LaunchAgents; do
	mkdir -p "$MNT/System/Library/$dir-missing"
	for f in "$MNT/System/Library/$dir"/*.plist; do
		p=$(plutil -extract Program raw "$f" 2>/dev/null || plutil -extract ProgramArguments.0 raw "$f" 2>/dev/null || true)
		if [ -n "$p" ] && [ ! -e "$MNT$p" ] && [ ! -L "$MNT$p" ]; then mv "$f" "$MNT/System/Library/$dir-missing/"; fi
	done
	echo "make-disk: $(ls "$MNT/System/Library/$dir-missing" | wc -l | tr -d ' ') $dir with missing programs set aside"
done
# syspolicyd's databases (ExecPolicy, SystemPolicy, KextPolicy...): it creates
# them, not the directory ("unable to open database file", then a CloudKit
# exception and SIGABRT); the readable configuration files come along.
mkdir -p "$MNT/private/var/db/SystemPolicyConfiguration"
cp /private/var/db/SystemPolicyConfiguration/*.plist "$MNT/private/var/db/SystemPolicyConfiguration/" 2>/dev/null || true
# The kernel's swap files: /System/Volumes/VM/swapfileN on macOS (the VM
# volume's mount point). Without the directory there is no swap ("Failed to
# open swap file 2" = ENOENT): once the compressor is full, memorystatus
# finds nothing to kill (vm-compressor-space-shortage) and the machine stalls.
mkdir -p "$MNT/System/Volumes/VM"
# --- end crash-loopers block
# world-readable /etc/passwd has the same accounts; no password is copied.
awk -F: '/^[^#]/ && NF >= 7 { printf "%s:*:%s:%s::0:0:%s:%s:%s\n", $1, $3, $4, $5, $6, $7 }' /etc/passwd > "$MNT/private/etc/master.passwd"
chmod 600 "$MNT/private/etc/master.passwd"
# System accounts' home folders (/etc/passwd), which a Mac creates at install
# and daemons need ("failed to resolve user's home directory": analyticsd exits
# at every launch, and others block on it): each one this Mac has and the disk
# lacks, empty, with this Mac's mode. Who owns it goes into the list the import
# applies after making the files root's (host/hfs-rootown.ts; nothing here can
# chown). No contents are copied.
account_homes() {   # "uid gid mode /folder" of every account's home on this Mac
	awk -F: '/^[^#]/ && NF >= 7 && $6 ~ /^\// { print $6 }' /etc/passwd | sort -u | while read -r h; do
		case $h in /|/var/empty|/var/root|/dev/*|/Users/*) continue ;; esac
		case $h in /var/*) h=/private$h ;; esac
		[ -d "$h" ] && [ ! -L "$h" ] && stat -f "%u %g %Mp%Lp $h" "$h" 2>/dev/null || true
	done
}
OWNERS="$MNT/System/Library/xnu-wasm/xnu-wasm-owners"
mkdir -p "${OWNERS%/*}"
echo "# uid gid mode|- R|- path: not plain root's (make-disk; host/hfs-rootown.ts)" > "$OWNERS"
homes=0
while read -r u g m h; do
	if [ ! -e "$MNT$h" ]; then mkdir -p "$MNT$h" && chmod "$m" "$MNT$h" && homes=$((homes + 1)); fi
	if [ -d "$MNT$h" ] && [ ! -L "$MNT$h" ]; then echo "$u $g $m - $h" >> "$OWNERS"; fi
done < <(account_homes)
echo "make-disk: $homes system accounts' home folders"
# cp drops the set-uid and set-gid bits (and nothing here can chown): a Mac's
# set-id programs go into the same list, with this Mac's owner, group and mode.
# Without them login, su, at, ps... run as the user: Terminal's shell ended with
# "login: could not determine audit condition" (auditon: root only). sudo and
# security_authtrampoline are not here: only root may read them.
set_ids() {
	find -x /bin /sbin /usr /System/Library /System/Applications \( -path /usr/local -o -path '*/PrivateHeaders' \) -prune -o -type f \( -perm -4000 -o -perm -2000 \) -exec stat -f "%u %g %Mp%Lp %N" {} + 2>/dev/null || true
}
setids=0
while read -r u g m f; do
	if [ -f "$MNT$f" ] && [ ! -L "$MNT$f" ]; then echo "$u $g $m - $f" >> "$OWNERS"; setids=$((setids + 1)); fi
done < <(set_ids)
echo "make-disk: $setids set-uid and set-gid programs"
# Multi-user boot on this kernel (see web/multiuser-prep.sh, which does the
# same to older images from single-user): stand-ins for daemons that need
# hardware a browser tab does not have, a root shell on the console, and
# configd's InterfaceNamer not waiting minutes for a network driver family.
echo "make-disk: multi-user setup"
# applekeystored: launchd's boot task keystore-init runs the program itself
# ("--init"), and Apple's faults there (no Secure Enclave, no Preboot): the
# stand-in is for that. Its launchd job is off (vm_no_answer_labels below): a
# stand-in that exits never answers com.apple.applekeystored's messages, so
# securityd waited for ever in the login's keychain step.
# watchdogd (IOWatchdog): its stand-in holds com.apple.unblock and
# com.apple.watchdogd.optin.registration the same way; launched once per boot
# in the GUI boots' logs, so nothing messaged it there. Left as it is.
for n in applekeystored watchdogd; do   # Secure Enclave keybags; the hardware watchdog
	[ -e "$MNT/usr/libexec/$n" ] && mv "$MNT/usr/libexec/$n" "$MNT/usr/libexec/$n.apple"
	cp /usr/bin/true "$MNT/usr/libexec/$n"
done
cat > "$MNT/System/Library/LaunchDaemons/org.xnu-wasm.console.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
<key>Label</key><string>org.xnu-wasm.console</string>
<key>ProgramArguments</key><array><string>/usr/bin/perl</string><string>-e</string>
<string>use POSIX qw(setsid); setsid(); open(my $t, "+&lt;", "/dev/console") or die "console: $!"; ioctl($t, 0x20007461, 0); open(STDIN, "&lt;&amp;", $t); open(STDOUT, "&gt;&amp;", $t); open(STDERR, "&gt;&amp;", $t); exec "/bin/bash", "-i";</string></array>
<key>EnvironmentVariables</key><dict><key>PS1</key><string>xnu-wasm# </string><key>HOME</key><string>/var/root</string><key>TERM</key><string>xterm-256color</string></dict>
<key>KeepAlive</key><true/>
</dict>
</plist>
PLIST
for k in WaitStackTimeout:1 WaitQuietTimeout:5; do
	plutil -replace "${k%%:*}" -float "${k##*:}" "$MNT/System/Library/SystemConfiguration/InterfaceNamer.bundle/Contents/Info.plist" 2>/dev/null || true
done

if [ "$PROFILE" = dev ] && [ -d /Library/Developer/CommandLineTools ]; then
	echo "make-disk: Command Line Tools (clang, git, python3)"
	copy /Library/Developer/CommandLineTools
fi
if [ "$PROFILE" = full ]; then
	echo "make-disk: frameworks' resources (the code is in the shared cache)"
	copy /System/Library/Frameworks
	copy /System/Library/PrivateFrameworks
	copy /System/Library/Fonts
	# the desktop session's other pieces over 4 MiB (the small ones are copied
	# above): WindowServer's HID event system loads HIDPlugins (without them it
	# never checks in com.apple.iohideventsystem and waits on itself in
	# WSInitialize), CoreImage filters, audio, input methods, app extensions.
	# Not: AssetsV2 (~28 GB), LinguisticData, Templates, kernels.
	for p in HIDPlugins CoreImage Components Audio "Input Methods" ExtensionKit QuickLook PreferencePanes Wallpapers UserNotifications Video; do
		copy "/System/Library/$p"
	done
fi

# ---- Apple's apps (full profile): what the Dock and Launchpad point at ----
# /System/Applications (all, incl. Utilities; 0.7 GB on this APFS volume, which compresses, ~1.3 GB copied), Safari from the App
# cryptex (macOS 26: /Applications/Safari.app is a symlink to
# ../System/Cryptexes/App/System/Applications/Safari.app, the same path here),
# and /System/iOSSupport (~0.6 GB copied): the resources and plug-ins of the iOS
# frameworks the Catalyst apps (Podcasts, News, Books, Home, ...) link; their
# code is in the shared cache. Before the static trust cache, so their cdhashes
# are in it. Not copied: /Applications' other contents (user-installed apps).
copy_apps() {
	copy /System/Applications
	copy /System/Cryptexes/App/System/Applications
	copy /System/iOSSupport
	mkdir -p "$MNT/Applications"
	[ -e "$MNT/System/Cryptexes/App/System/Applications/Safari.app" ] && ln -sfn ../System/Cryptexes/App/System/Applications/Safari.app "$MNT/Applications/Safari.app"
	return 0
}
if [ "$PROFILE" = full ]; then
	echo "make-disk: Apple's apps (/System/Applications, Safari, iOSSupport; ~1.9 GB)"
	copy_apps
fi

# ---- launchd jobs that cannot run here (networking agent) ----
# launchd keeps the Mach ports of a job whose daemon never checks in, so its
# callers wait forever: LaunchDaemons whose program is not on this image (7
# on cli) go to LaunchDaemons-missing, and without the GUI (profiles other
# than full) WindowServer too: its ports (com.apple.iohideventsystem, ...)
# held configd's network plug-ins: no DHCP in multi-user.
mkdir -p "$MNT/System/Library/LaunchDaemons-missing"
moved=0
for f in "$MNT"/System/Library/LaunchDaemons/*.plist; do
	p=$(plutil -extract Program raw "$f" 2>/dev/null || plutil -extract ProgramArguments.0 raw "$f" 2>/dev/null || true)
	if [ -n "$p" ] && [ ! -e "$MNT$p" ] && [ ! -L "$MNT$p" ]; then
		mv "$f" "$MNT/System/Library/LaunchDaemons-missing/" && moved=$((moved + 1))
	fi
done
if [ "$PROFILE" != full ] && [ -e "$MNT/System/Library/LaunchDaemons/com.apple.WindowServer.plist" ]; then
	mv "$MNT/System/Library/LaunchDaemons/com.apple.WindowServer.plist" "$MNT/System/Library/LaunchDaemons-missing/" && moved=$((moved + 1))
fi
echo "make-disk: $moved launchd jobs set aside (LaunchDaemons-missing)"
# ---- end launchd jobs ----

# ---- launchd overrides: a VirtualMac's hardware (XNU_VM_PROFILE) ----
# unset: cli and full turn off vm_failing_labels (below), every profile
# vm_no_answer_labels; 1: the long list too, any profile; 0: nothing.
# vm_no_answer_labels: applekeystored. Shown in one GUI boot: "launchctl bootout"
# of it let securityd go on ("applekeystored not available"). NOT tested: the
# job off through disabled.plist (that launchd then has no such service name,
# as after a bootout, is inferred).
# vm_failing_labels: two jobs that abort again and again here, 12-18 times
# each in five GUI boots' logs, for want of something this machine does not have:
# mobileactivationd validates an owner certificate from BootPolicy ("Failed to
# validate OIC"; not something to make up), cryptexd opens the Preboot volume
# and then lists the system cryptexes grafted on APFS. Tested: the disabled.plist
# mechanism, with the long list (mobileactivationd in it, cryptexd not), in two
# multi-user boots of 3 min at most. NOT tested: cryptexd off, these two alone,
# a GUI boot or a login with either off.
# The long list:
# Daemons for hardware and services a VM has none of (Wi-Fi, Bluetooth, NFC, a
# battery, thermal sensors, Touch ID, iCloud/Find My/push accounts, AirPlay,
# Spotlight indexing, Time Machine, software update, telemetry), turned off in
# launchd's own override database (what "launchctl disable" writes); the plists
# and binaries stay. Observed in single multi-user boots (busy host): airportd
# 46 s of guest CPU at guest uptime 19 min (fifth of all processes);
# thermalmonitord 20 s; cloudd and apsd crash-looped (16 crashes each in one
# 25 min boot, 4 and 14 in another). With the overrides the seven of
# these jobs that the controls' console logs name never show up there, and
# neither crash loop occurs (2 boots, 3 min at most).
# The long list is OFF by default: whether boots get faster is NOT established (one run
# reached the shell in 182 s against 86 s without it; agent-log) and nothing
# past the shell was tried with it. Uid 501 (the desktop user): the gui/501
# domain (that list is untested).
vm_disabled_labels() { cat <<'LABELS'
com.apple.airportd
com.apple.wifianalyticsd
com.apple.wifip2pd
com.apple.wifivelocityd
com.apple.wifiFirmwareLoader
com.apple.bluetoothd
com.apple.BluetoothUIService
com.apple.AirPlayXPCHelper
com.apple.nfcd
com.apple.rapportd
com.apple.thermalmonitord
com.apple.thermald
com.apple.PerfPowerServices
com.apple.PerfPowerServicesExtended
com.apple.perfpowermetricd
com.apple.powerdatad
com.apple.powerexperienced
com.apple.powerlogHelperd
com.apple.peakpowermanagerd
com.apple.usbpowerd
com.apple.biometrickitd
com.apple.prngseedd
com.apple.cloudd
com.apple.apsd
com.apple.icloud.findmydeviced
com.apple.icloud.searchpartyd
com.apple.findmymacd
com.apple.findmymacmessenger
com.apple.findmy.findmybeaconingd
com.apple.locationd
com.apple.analyticsd
com.apple.ecosystemanalyticsd
com.apple.audioanalyticsd
com.apple.osanalytics.osanalyticshelper
com.apple.symptomsd
com.apple.symptomsd-diag
com.apple.rtcreportingd
com.apple.spindump
com.apple.tailspind
com.apple.triald.system
com.apple.biomed
com.apple.coreduetd
com.apple.mobileassetd
com.apple.softwareupdated
com.apple.mobile.softwareupdated
com.apple.metadata.mds
com.apple.metadata.mds.index
com.apple.metadata.mds.index.readonly
com.apple.metadata.mds.scan
com.apple.metadata.mds.spindump
com.apple.backupd
com.apple.backupd-helper
org.cups.cupsd
org.cups.cups-lpd
LABELS
}
vm_failing_labels() { cat <<'LABELS'
com.apple.mobileactivationd
com.apple.security.cryptexd
LABELS
}
vm_user_disabled_labels() { cat <<'LABELS'
com.apple.photoanalysisd
com.apple.photolibraryd
com.apple.suggestd
com.apple.knowledge-agent
com.apple.cloudd
com.apple.bird
com.apple.triald
com.apple.tipsd
com.apple.gamed
com.apple.Siri.agent
com.apple.assistantd
com.apple.assistant_service
com.apple.corespeechd
com.apple.imagent
com.apple.homed
com.apple.remindd
com.apple.routined
com.apple.weatherd
com.apple.newsd
com.apple.sportsd
com.apple.passd
com.apple.parentalcontrols.check
com.apple.ScreenTimeAgent
com.apple.icloud.searchpartyuseragent
com.apple.findmymacmessenger
com.apple.AirPlayUIAgent
com.apple.BTServer.cloudpairing
com.apple.rapportd
com.apple.ContextStoreAgent
com.apple.amp.mediasharingd
com.apple.appleseed.seedusaged.postinstall
LABELS
}
# Jobs whose program here is a stand-in that cannot answer (make-disk's multi-user setup).
vm_no_answer_labels() { echo com.apple.applekeystored; }
disabled_plist() {
	echo '<?xml version="1.0" encoding="UTF-8"?>'
	echo '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
	echo '<plist version="1.0"><dict>'
	while read -r l; do [ -n "$l" ] && printf '\t<key>%s</key><true/>\n' "$l"; done
	echo '</dict></plist>'
}
case "${XNU_VM_PROFILE:-default}:$PROFILE" in
1:*) off="$(vm_no_answer_labels; vm_failing_labels; vm_disabled_labels)" ;;
default:cli|default:full) off="$(vm_no_answer_labels; vm_failing_labels)" ;;
default:*) off="$(vm_no_answer_labels)" ;;
*) off= ;;
esac
if [ -n "$off" ]; then
	mkdir -p "$MNT/private/var/db/com.apple.xpc.launchd"
	printf '%s\n' "$off" | disabled_plist > "$MNT/private/var/db/com.apple.xpc.launchd/disabled.plist"
	if [ "${XNU_VM_PROFILE:-}" = 1 ]; then
		vm_user_disabled_labels | disabled_plist > "$MNT/private/var/db/com.apple.xpc.launchd/disabled.501.plist"
	fi
	echo "make-disk: $(printf '%s\n' "$off" | wc -l | tr -d ' ') launchd jobs off for this machine (disabled.plist; XNU_VM_PROFILE=0: none)"
fi
# ---- end launchd overrides ----

# ---- Metal device, host GPU (gpu/metal2webgpu, docs/gpu-install.md section 1): full profile ----
# The XnuCpuMetal.bundle the site serves (gpu-bundle/XnuCpuMetal-bundle.tar.gz + .sha256,
# built by deploy/build-site.sh: xnulinux's plugin GPL-2.0-or-later, our libxnu_m2v.dylib MIT,
# own archive, own source archive at /source/xnu-cpu-metal-src.tar.gz). Only curl, shasum, tar
# and PlistBuddy here. XNU_GPU_BUNDLE=FILE: a local archive (FILE.sha256 beside it) instead of
# the site; XNU_GPU_BUNDLE_URL: another base URL; XNU_NO_GPU_BUNDLE=1: none (no desktop then).
# Before the static trust cache, so its code directories are in it.
GPU_ERR=
gpu_bundle_fetch() {  # gpu_bundle_fetch DIR: DIR/bundle.tar.gz, checked against its sha256
	local dir=$1 base want got
	if [ -n "${XNU_GPU_BUNDLE:-}" ]; then
		[ -f "$XNU_GPU_BUNDLE" ] || { GPU_ERR="XNU_GPU_BUNDLE=$XNU_GPU_BUNDLE is not a file"; return 1; }
		[ -f "$XNU_GPU_BUNDLE.sha256" ] || { GPU_ERR="no $XNU_GPU_BUNDLE.sha256 beside it"; return 1; }
		cp "$XNU_GPU_BUNDLE" "$dir/bundle.tar.gz" && cp "$XNU_GPU_BUNDLE.sha256" "$dir/bundle.sha256" || { GPU_ERR="cannot read $XNU_GPU_BUNDLE"; return 1; }
	else
		base=${XNU_GPU_BUNDLE_URL:-https://$SITE/gpu-bundle}
		curl -fsSL -o "$dir/bundle.tar.gz" "$base/XnuCpuMetal-bundle.tar.gz" 2>/dev/null || { GPU_ERR="cannot download $base/XnuCpuMetal-bundle.tar.gz"; return 1; }
		curl -fsSL -o "$dir/bundle.sha256" "$base/XnuCpuMetal-bundle.tar.gz.sha256" 2>/dev/null || { GPU_ERR="cannot download $base/XnuCpuMetal-bundle.tar.gz.sha256"; return 1; }
	fi
	want=$(awk 'NR == 1 { print $1 }' "$dir/bundle.sha256")
	case "$want" in *[!0-9a-f]*|"") GPU_ERR="the .sha256 file does not hold a sha256"; return 1 ;; esac
	[ "${#want}" = 64 ] || { GPU_ERR="the .sha256 file does not hold a sha256"; return 1; }
	got=$(shasum -a 256 "$dir/bundle.tar.gz" | awk '{ print $1 }')
	[ "$got" = "$want" ] || { GPU_ERR="sha256 mismatch: the archive is $got, expected $want"; return 1; }
}
gpu_bundle_install() {  # gpu_bundle_install MNT DIR: unpack into MNT/Library/GPUBundles, WindowServer's variable
	local mnt=$1 dir=$2 ws
	# only XnuCpuMetal.bundle/..., nothing absolute or with ..
	tar -tzf "$dir/bundle.tar.gz" > "$dir/bundle.list" 2>/dev/null || { GPU_ERR="the archive does not unpack"; return 1; }
	if grep -q -E '^/|(^|/)\.\.(/|$)' "$dir/bundle.list" || grep -q -v '^XnuCpuMetal\.bundle/' "$dir/bundle.list"; then
		GPU_ERR="the archive holds files outside XnuCpuMetal.bundle/"; return 1
	fi
	mkdir -p "$mnt/Library/GPUBundles" && rm -rf "$mnt/Library/GPUBundles/XnuCpuMetal.bundle" || { GPU_ERR="cannot write $mnt/Library/GPUBundles"; return 1; }
	# no owner to set: as for the rest of the disk, the site makes everything root's when it imports
	tar -xzf "$dir/bundle.tar.gz" -C "$mnt/Library/GPUBundles" || { GPU_ERR="the archive did not unpack"; return 1; }
	[ -f "$mnt/Library/GPUBundles/XnuCpuMetal.bundle/Contents/MacOS/XnuCpuMetal" ] || { GPU_ERR="no Contents/MacOS/XnuCpuMetal in the archive"; return 1; }
	# no generic shaders in WindowServer's job (gpu/metal2webgpu/tools/stage-host-backend.sh does the same)
	ws="$mnt/System/Library/LaunchDaemons/com.apple.WindowServer.plist"
	[ -f "$ws" ] || { GPU_ERR="no WindowServer job at $ws"; return 1; }
	/usr/libexec/PlistBuddy -c 'Add :EnvironmentVariables dict' "$ws" 2>/dev/null || true
	/usr/libexec/PlistBuddy -c 'Delete :EnvironmentVariables:CA_DISABLE_GENERIC_SHADERS' "$ws" 2>/dev/null || true
	/usr/libexec/PlistBuddy -c 'Add :EnvironmentVariables:CA_DISABLE_GENERIC_SHADERS string 1' "$ws" || { GPU_ERR="PlistBuddy could not edit $ws"; return 1; }
}
if [ "$PROFILE" = full ] && [ "${XNU_LAVAPIPE:-}" != 1 ]; then
	if [ "${XNU_NO_GPU_BUNDLE:-}" = 1 ]; then
		echo "make-disk: no Metal device bundle (XNU_NO_GPU_BUNDLE=1): the desktop cannot start on this disk"
	else
		echo "make-disk: Metal device bundle (host GPU, from ${XNU_GPU_BUNDLE:-${XNU_GPU_BUNDLE_URL:-https://$SITE/gpu-bundle}})"
		mkdir "$WORK/gpu-bundle"
		if gpu_bundle_fetch "$WORK/gpu-bundle" && gpu_bundle_install "$MNT" "$WORK/gpu-bundle"; then
			echo "make-disk: Metal device bundle installed (sha256 verified)"
		else
			echo "make-disk: the Metal device bundle could not be installed: $GPU_ERR" >&2
			echo "make-disk: a full image without it cannot show a desktop. Try again, or XNU_NO_GPU_BUNDLE=1 to make the image anyway." >&2
			exit 1
		fi
	fi
fi
# ---- end Metal device, host GPU ----

# ---- Metal device, lavapipe (tools/xnu-gpu): parked, XNU_LAVAPIPE=1 only ----
# A built XnuCpuMetal.bundle (software Vulkan), if any.
# XNU_WASM_GPU_BUNDLE, else the repo's build output. The kernel's IOAccelerator
# names it; WindowServer needs a Metal device. Relabeled arm64e (kwemu runs PAC
# as NOPs) and ad-hoc signed here.
GPU_BUNDLE=${XNU_WASM_GPU_BUNDLE:-$(cd "$(dirname "$0")/.." 2>/dev/null && pwd)/work/xnulinux/gpu/xnu-cpu-metal/dist/XnuCpuMetal.bundle}
if [ "${XNU_LAVAPIPE:-}" = 1 ] && [ -d "$GPU_BUNDLE/Contents/MacOS" ]; then
	echo "make-disk: Metal device bundle (XnuCpuMetal, lavapipe)"
	mkdir -p "$MNT/Library/GPUBundles"
	rm -rf "$MNT/Library/GPUBundles/XnuCpuMetal.bundle"
	cp -R "$GPU_BUNDLE" "$MNT/Library/GPUBundles/"
	GB="$MNT/Library/GPUBundles/XnuCpuMetal.bundle"
	python3 - "$GB/Contents/MacOS/XnuCpuMetal" "$GB"/Contents/Frameworks/*.dylib <<'PY'
import struct, sys
for p in sys.argv[1:]:
    with open(p, 'r+b') as f:
        magic, cpu, sub = struct.unpack('<III', f.read(12))
        if magic == 0xfeedfacf and cpu == 0x0100000c:
            f.seek(8); f.write(struct.pack('<I', 0x80000002))
PY
	for f in "$GB"/Contents/Frameworks/*.dylib "$GB/Contents/MacOS/XnuCpuMetal" "$GB"; do codesign -s - --force "$f" 2>/dev/null || true; done
fi
# ---- end Metal device, lavapipe ----

# ---- opendirectoryd on HFS+ (tools/guest/od-nullsafe-lock.c): its SecureToken
# context needs an APFS volume, so it is NULL here, and PlistFile locked it
# after every successful password check: opendirectoryd crashed on each local
# login (dscl -authonly, loginwindow). The interposer makes NULL locks no-ops.
OD_SHIM_SRC=$(cd "$(dirname "$0")/.." 2>/dev/null && pwd)/tools/guest/od-nullsafe-lock.c
OD_PLIST="$MNT/System/Library/LaunchDaemons/com.apple.opendirectoryd.plist"
if [ -f "$OD_PLIST" ]; then
	mkdir -p "$MNT/usr/local/lib"
	if [ -f "$OD_SHIM_SRC" ] && xcrun -f clang >/dev/null 2>&1; then
		xcrun clang -arch arm64e -dynamiclib -O2 -o "$MNT/usr/local/lib/od-nullsafe-lock.dylib" "$OD_SHIM_SRC" || true
	else
		curl -fsSL -o "$MNT/usr/local/lib/od-nullsafe-lock.dylib" "https://$SITE/guest/od-nullsafe-lock.dylib" 2>/dev/null || true
	fi
	if [ -f "$MNT/usr/local/lib/od-nullsafe-lock.dylib" ]; then
		codesign -s - --force "$MNT/usr/local/lib/od-nullsafe-lock.dylib" 2>/dev/null || true
		echo "make-disk: opendirectoryd NULL-lock interposer"
		plutil -extract EnvironmentVariables raw "$OD_PLIST" >/dev/null 2>&1 || plutil -insert EnvironmentVariables -dictionary "$OD_PLIST"
		plutil -replace EnvironmentVariables.DYLD_INSERT_LIBRARIES -string /usr/local/lib/od-nullsafe-lock.dylib "$OD_PLIST"
	fi
fi
# ---- end opendirectoryd ----

# ---- desktop user (tools/xnu-gui/desktop-user.sh): full profile only ----
# a local admin "xnu" (password xnu) that loginwindow logs in by itself, no
# Setup Assistant; the image's own system accounts stay as make_dslocal made them
if [ "$PROFILE" = full ]; then
	DU="$(cd "$(dirname "$0")/.." 2>/dev/null && pwd)/tools/xnu-gui/desktop-user.sh"
	if [ -f "$DU" ]; then
		bash "$DU" "$MNT" xnu xnu
	elif curl -fsSL "https://$SITE/tools/xnu-gui/desktop-user.sh" -o "$WORK/desktop-user.sh" 2>/dev/null; then
		bash "$WORK/desktop-user.sh" "$MNT" xnu xnu
	fi
fi
# ---- end desktop user ----

# ---- static trust cache (docs/code-signing.md): what Preboot holds on a Mac.
# The cdhash of every code directory of every signed Mach-O and dyld shared
# cache file on the disk, in Apple's trust cache format (version 2, sorted);
# the kernel loads it at boot and treats that code as platform code
# (CS_PLATFORM_BINARY), as AMFI does. Last, so it covers everything above.
# static_trust_cache ROOT OUT: scan the tree at ROOT, write the cache file OUT
# (also used by hand on a mounted image: sed -n '/^static_trust_cache()/,/^}/p')
static_trust_cache() {
perl -MDigest::SHA=sha1,sha256,sha384 -e '
	use strict; my ($root, $out) = @ARGV; my %tc; my $files = 0;
	my %H = (1 => \&sha1, 2 => \&sha256, 3 => \&sha256, 4 => \&sha384);
	sub rd { my ($fh, $off, $len) = @_; my $b = ""; seek($fh, $off, 0) or return ""; read($fh, $b, $len); $b }
	sub cds {   # (cdhash, hash type) of each code directory in the SuperBlob at $off
		my ($fh, $off, $size) = @_; my $b = rd($fh, $off, $size); return () if length($b) < 12;
		my ($m, undef, $n) = unpack("N3", $b); return () if $m != 0xfade0cc0; my @r;
		for my $i (0 .. ($n > 64 ? 64 : $n) - 1) {
			last if 20 + 8 * $i > length($b); my ($t, $o) = unpack("N2", substr($b, 12 + 8 * $i, 8));
			next unless $t == 0 || ($t >= 0x1000 && $t < 0x1005); next if $o + 40 > length($b);
			my ($cm, $cl) = unpack("N2", substr($b, $o, 8)); next if $cm != 0xfade0c02 || $o + $cl > length($b);
			my $ht = ord(substr($b, $o + 37, 1)); next unless $H{$ht};
			push @r, [substr($H{$ht}->(substr($b, $o, $cl)), 0, 20), $ht];
		}
		@r;
	}
	sub macho {
		my ($fh, $base) = @_; my $h = rd($fh, $base, 32); return () if length($h) < 32 || unpack("V", $h) != 0xfeedfacf;
		my ($ncmds, $sz) = unpack("V2", substr($h, 16, 8)); my $c = rd($fh, $base + 32, $sz > 1 << 20 ? 1 << 20 : $sz); my $p = 0;
		for (1 .. $ncmds) {
			last if $p + 8 > length($c); my ($cmd, $cs) = unpack("V2", substr($c, $p, 8));
			return cds($fh, $base + unpack("V", substr($c, $p + 8, 4)), unpack("V", substr($c, $p + 12, 4))) if $cmd == 0x1d && $p + 16 <= length($c);
			last if $cs < 8; $p += $cs;
		}
		();
	}
	sub entries {
		my ($path) = @_; open(my $fh, "<:raw", $path) or return (); my $h = rd($fh, 0, 64); return () if length($h) < 8;
		return macho($fh, 0) if unpack("V", $h) == 0xfeedfacf;
		my $be = unpack("N", $h);
		if ($be == 0xcafebabe || $be == 0xcafebabf) {   # fat
			my $n = unpack("N", substr($h, 4, 4)); return () if $n > 32; my @r;   # (Java class files share the magic)
			my $a = rd($fh, 8, $n * ($be == 0xcafebabe ? 20 : 32));
			for my $i (0 .. $n - 1) {
				my $off = $be == 0xcafebabe ? unpack("N", substr($a, 20 * $i + 8, 4)) : unpack("Q>", substr($a, 32 * $i + 8, 8));
				push @r, macho($fh, $off);
			}
			return @r;
		}
		if (substr($h, 0, 7) eq "dyld_v1") { my ($o, $s) = unpack("Q<2", substr($h, 0x28, 16)); return $s ? cds($fh, $o, $s) : () }
		();
	}
	use File::Find;
	find({ no_chdir => 1, wanted => sub { return if -l $_ || !-f _; my @e = entries($_); $files++ if @e; $tc{$_->[0]} //= $_->[1] for @e } }, $root);
	my @k = sort keys %tc;
	open(my $o, ">:raw", $out) or die "$out: $!";
	print $o pack("V a16 V", 2, join("", map { chr(int(rand(256))) } 1 .. 16), scalar @k);
	print $o pack("a20 C4", $_, $tc{$_}, 0, 0, 0) for @k;
	printf "make-disk: trust cache: %d cdhashes from %d signed files\n", scalar @k, $files;
' "$1" "$2"
}
echo "make-disk: static trust cache"
mkdir -p "$MNT/System/Library/xnu-wasm"
static_trust_cache "$MNT" "$MNT/System/Library/xnu-wasm/StaticTrustCache"
# ---- end static trust cache ----

sw_vers > "$MNT/.xnu-wasm-source"
du -sh "$MNT" | sed 's/^/make-disk: contents /'
[ -s "$WORK/copy-errors.txt" ] && echo "make-disk: $(wc -l < "$WORK/copy-errors.txt" | tr -d ' ') files not readable as you (skipped; see below)" && head -5 "$WORK/copy-errors.txt"

hdiutil detach -quiet "$MNT"; MNT=
echo "make-disk: compressing"
rm -f "$OUT"
hdiutil convert -quiet "$IMG" -format UDZO -imagekey zlib-level=1 -o "$OUT"
echo "make-disk: wrote $OUT ($(du -h "$OUT" | cut -f1))"
echo "Open https://$SITE (or the local page) and drop that file in."
[ -n "${XNU_WASM_OUT:-}" ] || open -R "$OUT" 2>/dev/null || true
