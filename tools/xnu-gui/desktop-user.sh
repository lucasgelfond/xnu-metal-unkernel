#!/bin/bash
# A desktop user that logs in by itself, on a mounted macOS root (make-disk's
# full profile, or a never-booted image attached on the host):
#   tools/xnu-gui/desktop-user.sh MNT [NAME [PASSWORD]]   (default xnu / xnu)
# - dslocal user record: uid 501, gid 20 (staff), admin, home /Users/NAME,
#   zsh, ShadowHashData (SALTED-SHA512-PBKDF2, computed with perl: macOS
#   always has it; python3 may be a Command Line Tools stub)
# - loginwindow autologin (autoLoginUser + /etc/kcpassword, Apple's XOR key)
# - no Setup Assistant (/var/db/.AppleSetupDone)
# - the home's owner in the image's owners list (files made here are the host
#   user's; hfs-rootown.mjs turns those into root's, then applies the list)
set -euo pipefail
MNT=$1; NAME=${2:-xnu}; PASS=${3:-xnu}
UID_=501; GID_=20
D="$MNT/private/var/db/dslocal/nodes/Default"
[ -d "$D/users" ] || { echo "desktop-user: no dslocal at $D" >&2; exit 1; }
GUID=$(uuidgen)

# PBKDF2-HMAC-SHA512, 128-byte key (the ShadowHash format), 1000 rounds: under
# emulation opendirectoryd verifies it at every login
read -r SALT ENTROPY < <(perl -MDigest::SHA=hmac_sha512 -e '
	my ($p, $iter) = @ARGV; my $salt = join "", map { chr int rand 256 } 1..32;
	my $out = ""; for (my $blk = 1; length($out) < 128; $blk++) {
		my $u = hmac_sha512($salt . pack("N", $blk), $p); my $t = $u;
		for (2..$iter) { $u = hmac_sha512($u, $p); $t ^= $u } $out .= $t }
	print unpack("H*", $salt), " ", unpack("H*", substr($out, 0, 128)), "\n"' "$PASS" 1000)
b64() { xxd -r -p | base64 | tr -d '\n'; }
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
cat > "$W/shadow.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>SALTED-SHA512-PBKDF2</key><dict>
<key>entropy</key><data>$(printf %s "$ENTROPY" | b64)</data>
<key>iterations</key><integer>1000</integer>
<key>salt</key><data>$(printf %s "$SALT" | b64)</data>
</dict></dict></plist>
EOF
plutil -convert binary1 "$W/shadow.plist"
SHADOW=$(base64 < "$W/shadow.plist" | tr -d '\n')
cat > "$D/users/$NAME.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>name</key><array><string>$NAME</string></array>
<key>realname</key><array><string>$NAME</string></array>
<key>uid</key><array><string>$UID_</string></array>
<key>gid</key><array><string>$GID_</string></array>
<key>home</key><array><string>/Users/$NAME</string></array>
<key>shell</key><array><string>/bin/zsh</string></array>
<key>generateduid</key><array><string>$GUID</string></array>
<key>authentication_authority</key><array><string>;ShadowHash;HASHLIST:&lt;SALTED-SHA512-PBKDF2&gt;</string></array>
<key>passwd</key><array><string>********</string></array>
<key>ShadowHashData</key><array><data>$SHADOW</data></array>
</dict></plist>
EOF
chmod 600 "$D/users/$NAME.plist"
for g in admin staff; do
	f="$D/groups/$g.plist"; [ -f "$f" ] || continue
	plutil -extract users json -o /dev/null "$f" 2>/dev/null || plutil -insert users -json '[]' "$f"
	plutil -insert users.0 -string "$NAME" "$f"
	plutil -extract groupmembers json -o /dev/null "$f" 2>/dev/null || plutil -insert groupmembers -json '[]' "$f"
	plutil -insert groupmembers.0 -string "$GUID" "$f"
done

mkdir -p "$MNT/Users/$NAME/Library/Preferences" "$MNT/Users/$NAME/Desktop" "$MNT/Users/$NAME/Documents" "$MNT/Library/Preferences"
# loginwindow autologin; /etc/kcpassword: the password XORed with Apple's key, padded to 12
plutil -create xml1 "$W/lw.plist" 2>/dev/null || printf '<?xml version="1.0"?><plist version="1.0"><dict/></plist>' > "$W/lw.plist"
[ -f "$MNT/Library/Preferences/com.apple.loginwindow.plist" ] && cp "$MNT/Library/Preferences/com.apple.loginwindow.plist" "$W/lw.plist"
plutil -replace autoLoginUser -string "$NAME" "$W/lw.plist"
plutil -replace autoLoginUserUID -integer "$UID_" "$W/lw.plist"
cp "$W/lw.plist" "$MNT/Library/Preferences/com.apple.loginwindow.plist"
perl -e 'my @k = (0x7D,0x89,0x52,0x23,0xD2,0xBC,0xDD,0xEA,0xA3,0xB9,0x1F); my $p = shift;
	my $n = length($p) + 1; $n += 12 - $n % 12 if $n % 12; my $o = "";
	for my $i (0..$n-1) { my $c = $i < length($p) ? ord substr($p, $i, 1) : 0; $o .= chr($c ^ $k[$i % @k]) } print $o' "$PASS" > "$MNT/private/etc/kcpassword"
chmod 600 "$MNT/private/etc/kcpassword"
touch "$MNT/private/var/db/.AppleSetupDone"
# per-user: no Setup Assistant panes, no "what's new"
plutil -create xml1 "$MNT/Users/$NAME/Library/Preferences/com.apple.SetupAssistant.plist" 2>/dev/null || true
for k in DidSeeCloudSetup DidSeeSiriSetup DidSeePrivacy DidSeeTouchIDSetup DidSeeScreenTime DidSeeAppearanceSetup DidSeeAccessibility DidSeeActivationLock DidSeeTermsOfAddress DidSeeApplePaySetup; do
	plutil -replace "$k" -bool true "$MNT/Users/$NAME/Library/Preferences/com.apple.SetupAssistant.plist"
done
# ...nor after an "upgrade": the versions it was last run for (loginwindow opens it, and waits, in every session
# otherwise: out1, 2026-11-30), and the managed preferences an administrator skips the panes with
SV="$MNT/System/Library/CoreServices/SystemVersion.plist"
VER=$(plutil -extract ProductVersion raw "$SV"); BUILD=$(plutil -extract ProductBuildVersion raw "$SV")
SA="$MNT/Users/$NAME/Library/Preferences/com.apple.SetupAssistant.plist"
for k in Cloud Diagnostics Intelligence Siri Sync AgeRangeSelection NewFeatures StorageServices; do plutil -replace "LastSeen${k}ProductVersion" -string "$VER" "$SA"; done
for k in LastSeenBuddyBuildVersion LastPreLoginTasksPerformedBuild PreviousBuildVersion InitialSetupBuildVersion; do plutil -replace "$k" -string "$BUILD" "$SA"; done
for k in LastPreLoginTasksPerformedVersion PreviousSystemVersion InitialSetupProductVersion LastLaunchedMiniBuddyForStorageServicesVersion; do plutil -replace "$k" -string "$VER" "$SA"; done
plutil -replace MiniBuddyShouldLaunchToResumeSetup -bool false "$SA"
plutil -replace SkipFirstLoginOptimization -bool true "$SA"
mkdir -p "$MNT/Library/Managed Preferences"
f="$MNT/Library/Managed Preferences/com.apple.SetupAssistant.managed.plist"
plutil -create xml1 "$f"
for k in SkipCloudSetup SkipSiriSetup SkipPrivacySetup SkipiCloudStorageSetup SkipTrueTone SkipAppearance SkipTouchIDSetup SkipScreenTime SkipAccessibility SkipUnlockWithWatch; do plutil -replace "$k" -bool true "$f"; done
# our virtual keyboard (port/hid-wasm/XNUWasmHIDDevice.cpp) is of a known type, 40 (ANSI): PID-VID-country (33), the key
# KeyboardSetupAssistant writes; without it the assistant opens over the desktop and waits
plutil -create xml1 "$MNT/Library/Preferences/com.apple.keyboardtype.plist"
plutil -replace keyboardtype -json '{"1-1575-33": 40, "1-1575-0": 40}' "$MNT/Library/Preferences/com.apple.keyboardtype.plist"
# a VM's desktop has no idle lock: a boot's input is the host's, and a screen
# saver or lock after 20 minutes hides what the guest does (out1, 2026-11-30:
# desktop at 12:11:10, black with the input menu and clock at 12:11:36). Forced
# preferences (Managed Preferences) and the users' own, as a profile would;
# idleTime 0 is "never", for the login window too.
mkdir -p "$MNT/Library/Managed Preferences"
for f in "$MNT/Library/Managed Preferences/com.apple.screensaver.plist" "$MNT/Library/Preferences/com.apple.screensaver.plist" "$MNT/Users/$NAME/Library/Preferences/com.apple.screensaver.plist"; do
	plutil -create xml1 "$f"
	for k in idleTime loginWindowIdleTime askForPassword askForPasswordDelay; do plutil -replace "$k" -integer 0 "$f"; done
done
# nor does its display or the machine sleep (out of the box on mains: the display after 10 minutes without input, the
# machine after 1): nobody is there to wake it, the picture stops being drawn and hidden apps are napped.
# powerd reads this file; "AC Power" is what our power source is, the other two for a source it might report.
PM="$MNT/Library/Preferences/com.apple.PowerManagement.plist"
[ -f "$PM" ] || plutil -create xml1 "$PM"
for src in "AC Power" "Battery Power" "UPS Power"; do
	plutil -extract "$src" json -o /dev/null "$PM" 2>/dev/null || plutil -insert "$src" -json '{}' "$PM"
	for k in "Display Sleep Timer" "System Sleep Timer" "Disk Sleep Timer"; do
		plutil -replace "$src.$k" -integer 0 "$PM" 2>/dev/null || plutil -insert "$src.$k" -integer 0 "$PM"
	done
done
# the home is the user's from the import on (host/hfs-rootown.ts reads this
# list; tools/xnu-node/hfs-rootown.ts for an image attached on the host). A
# first-boot "chown" job did it before: 180-240 s into a GUI boot, after the
# login had begun.
mkdir -p "$MNT/System/Library/xnu-wasm"
echo "$UID_ $GID_ - R /Users/$NAME" >> "$MNT/System/Library/xnu-wasm/xnu-wasm-owners"
rm -f "$MNT/System/Library/LaunchDaemons/org.xnu-wasm.home.plist"
echo "desktop-user: $NAME (uid $UID_, admin), autologin"
