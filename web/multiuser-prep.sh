mount -uw /
for n in applekeystored watchdogd; do [ -e /usr/libexec/$n.apple ] || mv /usr/libexec/$n /usr/libexec/$n.apple; cp /usr/bin/true /usr/libexec/$n; done
# applekeystored's stand-in is for launchd's boot task (Apple's "--init" faults here); as a service it never answers (securityd waits for ever at login): job off
D=/private/var/db/com.apple.xpc.launchd/disabled.plist; mkdir -p "${D%/*}"; DL=(com.apple.applekeystored); UL=()   # the labels are written once at the end (mkplist): a plutil process per label took minutes here
# system accounts' homes the image lacks (analyticsd exits without its): owner from master.passwd, mode 0750 (make-disk has this Mac's modes)
awk -F: '$9 ~ /^\/var\/(db\/|networkd$|ma$)/ {print $3":"$4" /private"$9}' /etc/master.passwd | while read o h; do [ -e $h ] || { mkdir -p $h; chown $o $h; chmod 750 $h; }; done
# the desktop user's home is the user's before the login starts (the first-boot chown job took minutes)
[ -d /Users/xnu ] && chown -R 501:20 /Users/xnu; rm -f /System/Library/LaunchDaemons/org.xnu-wasm.home.plist
mkdir -p /private/var/log/com.apple.xpc.launchd /private/var/folders
cat > /System/Library/LaunchDaemons/org.xnu-wasm.console.plist <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
<key>Label</key><string>org.xnu-wasm.console</string>
<!-- a session with the console as its controlling terminal (TIOCSCTTY), then bash: macOS has no setsid(1) -->
<key>ProgramArguments</key><array><string>/usr/bin/perl</string><string>-e</string>
<string>use POSIX qw(setsid); setsid(); open(my $t, "+&lt;", "/dev/console") or die "console: $!"; ioctl($t, 0x20007461, 0); syswrite($t, "xnu-wasm: console shell (pid $$)\n"); open(STDIN, "&lt;&amp;", $t); open(STDOUT, "&gt;&amp;", $t); open(STDERR, "&gt;&amp;", $t); exec "/bin/bash", "-i";</string></array>
<key>EnvironmentVariables</key><dict><key>PS1</key><string>xnu-wasm# </string><key>HOME</key><string>/var/root</string><key>TERM</key><string>xterm-256color</string></dict>
<key>ProcessType</key><string>Interactive</string>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
</dict>
</plist>
PLIST
# configd's InterfaceNamer waits minutes for IONetworkStack (IONetworkingFamily, not here) before any network plug-in runs
plutil -replace WaitStackTimeout -float 1 /System/Library/SystemConfiguration/InterfaceNamer.bundle/Contents/Info.plist
plutil -replace WaitQuietTimeout -float 5 /System/Library/SystemConfiguration/InterfaceNamer.bundle/Contents/Info.plist
[ -s /etc/master.passwd ] || { awk -F: '/^[^#]/ && NF >= 7 { printf "%s:*:%s:%s::0:0:%s:%s:%s\n", $1, $3, $4, $5, $6, $7 }' /etc/passwd > /etc/master.passwd; chmod 600 /etc/master.passwd; }
# bundles whose top-level symlinks became directories (older make-disk): dlopen of FSEvents failed (cfprefsd crashed)
for d in /System/Library/Frameworks/*.framework/* /System/Library/PrivateFrameworks/*.framework/* /System/Library/Frameworks/*.framework/Versions/A/Frameworks/*.framework/*; do n=${d##*/}; f=${d%/*}; if [ -d "$d" ] && [ ! -L "$d" ] && [ "$n" != Versions ] && [ -d "$f/Versions/Current/$n" ]; then cp -R "$d/" "$f/Versions/Current/$n/" && rm -rf "$d" && ln -s "Versions/Current/$n" "$d" && true; fi; done
# LaunchAgents whose program is not on the disk (older make-disk): launchd holds their event subscriptions (UserEventAgent aborted on ESRCH)
# jobs whose program is missing move to <dir>-missing. One perl reads all plists of a directory (plutil only for a binary one): a plutil or two per plist was ~700 processes
missing() { /usr/bin/perl -e 'my ($d, $m) = @ARGV; mkdir $m; for my $f (glob("$d/*.plist")) { open(my $h, "<", $f) or next; local $/; my $c = <$h>; close $h; my $p; if ($c =~ /^<\?xml/) { if ($c =~ m{<key>Program</key>\s*<string>([^<]*)</string>}) { $p = $1 } elsif ($c =~ m{<key>ProgramArguments</key>\s*<array>\s*<string>([^<]*)</string>}) { $p = $1 } if (defined $p) { $p =~ s/&amp;/&/g; $p =~ s/&lt;/</g; $p =~ s/&gt;/>/g } } else { $p = `plutil -extract Program raw "$f" 2>/dev/null`; $p = `plutil -extract ProgramArguments.0 raw "$f" 2>/dev/null` unless length $p; $p =~ s/\n+$// } if (length $p && !-e $p) { my ($b) = $f =~ m{([^/]*)$}; rename $f, "$m/$b" } }' "$1" "$2"; }
missing /System/Library/LaunchAgents /System/Library/LaunchAgents-missing
mkdir -p /private/var/db/SystemPolicyConfiguration
# the kernel's swap files go to /System/Volumes/VM (missing: no swap; a full compressor stalls the machine)
mkdir -p /System/Volumes/VM
# launchd jobs whose program is missing (and WindowServer, on images without the GUI's Metal bundle) hold their ports forever: configd's network plug-ins waited (no DHCP)
missing /System/Library/LaunchDaemons /System/Library/LaunchDaemons-missing; [ -d /Library/GPUBundles/XnuCpuMetal.bundle ] || mv /System/Library/LaunchDaemons/com.apple.WindowServer.plist /System/Library/LaunchDaemons-missing/ 2>/dev/null; true
# Services this machine never needs (no network hardware, no Apple ID/iCloud, no updates, no Siri, no Bluetooth/Wi-Fi radio): disabled in launchd's
# disabled.plist (system domain) and disabled.501.plist (gui/501) before launchd reads them; version marker below (web/worker.mjs PREP_VERSION).
# tier 1 system: analytics/crash-upload (analyticsd crash-loops), software update, MDM, push, Wi-Fi/Bluetooth/AirPlay radios, iCloud/Find My/backup, network telemetry
U=/private/var/db/com.apple.xpc.launchd/disabled.501.plist; dis() { f=$1; shift; if [ "$f" = "$D" ]; then DL+=("$@"); else UL+=("$@"); fi; }
dis $D com.apple.analyticsd com.apple.osanalytics.osanalyticshelper com.apple.SubmitDiagInfo com.apple.softwareupdated com.apple.mobile.softwareupdated com.apple.MobileSoftwareUpdate.CleanupPreparePathService com.apple.suhelperd com.apple.mdmclient.daemon com.apple.apsd
dis $D com.apple.airportd com.apple.wifip2pd com.apple.wifiFirmwareLoader com.apple.WirelessRadioManager com.apple.bluetoothd com.apple.icloud.findmydeviced com.apple.icloud.searchpartyd com.apple.findmymacd com.apple.cloudd
dis $D com.apple.nearbyd com.apple.backupd com.apple.symptomsd com.apple.rtcreportingd com.apple.accessoryupdaterd com.apple.AirPlayXPCHelper com.apple.spindump com.apple.PerfPowerTelemetryClientRegistrationService com.apple.systemstats.analysis
dis $D com.apple.ospredictiond
# tier 2 system: usage/prediction daemons, speech, Spotlight indexing (mds), asset subscriptions: nothing in a one-user browser VM reads them
dis $D com.apple.coreduetd com.apple.contextstored com.apple.biomed com.apple.triald.system com.apple.AppleCredentialManagerDaemon com.apple.countryd com.apple.corespeechd_system com.apple.PerfPowerServices com.apple.metadata.mds
dis $D com.apple.assetsubscriptiond
# tier 1 user agents (gui/501): iCloud/bird/photos/accounts/commerce, Messages-side services, Find My, sharing/rapport, update notifier, diagnostics
dis $U com.apple.bird com.apple.cloudd com.apple.photolibraryd com.apple.akd com.apple.appleaccountd com.apple.commerce com.apple.amp.mediasharingd com.apple.CommCenter com.apple.StatusKitAgent
dis $U com.apple.icloud.searchpartyuseragent com.apple.liveactivitiesd com.apple.CallHistoryPluginHelper com.apple.appplaceholdersyncd com.apple.cmio.ContinuityCaptureAgent com.apple.findmy.findmylocateagent com.apple.BTServer.cloudpairing com.apple.SoftwareUpdateNotificationManager com.apple.sharingd
dis $U com.apple.rapportd com.apple.followupd com.apple.itunescloudd com.apple.frauddefensed com.apple.mobilerepaird com.apple.diagnostics_agent com.apple.spindump_agent
# tier 2 user agents: Siri/assistant/suggestions/knowledge, Messages/FaceTime, ScreenTime, Spotlight user side, Biome, duet, location-routine, geo, social, AMS
dis $U com.apple.duetexpertd com.apple.siri.context.service com.apple.parsecd com.apple.assistantd com.apple.assistant_cdmd com.apple.siriknowledged com.apple.sirittsd com.apple.siriactionsd com.apple.suggestd
dis $U com.apple.knowledge-agent com.apple.imagent com.apple.identityservicesd com.apple.telephonyutilities.callservicesd com.apple.imdpersistence.IMDPersistenceAgent com.apple.imcore.imtransferagent com.apple.icdd com.apple.familycircled com.apple.ScreenTimeAgent
dis $U com.apple.remindd com.apple.routined com.apple.cdpd com.apple.mobiletimerd com.apple.milod com.apple.corespotlightd com.apple.Spotlight com.apple.metadata.mdbulkimport com.apple.sociallayerd
dis $U com.apple.generativeexperiencesd com.apple.textunderstandingd com.apple.intelligentroutingd com.apple.amsaccountsd com.apple.amsengagementd com.apple.calaccessd com.apple.donotdisturbd com.apple.chronod com.apple.BiomeAgent
dis $U com.apple.AMPDeviceDiscoveryAgent com.apple.assessmentagent com.apple.videoconference.camera com.apple.triald com.apple.networkserviceproxy com.apple.geod com.apple.linkd com.apple.xtyped com.apple.syncdefaultsd
dis $U com.apple.dmd com.apple.transparencyd com.apple.replicatord
# tier 3: CPU burners measured over a TextEdit launch (docs/profile-2026-12-04.md): heard (accessibility hearing devices, 11-34 s of guest CPU per launch), coreaudiod (no audio hardware here: it waits for IOAudio matches, 13-26 s)
dis $U com.apple.accessibility.heard com.apple.aps.heard
dis $D com.apple.audio.coreaudiod
# tier 4: idle boot CPU burners measured at Dock (49.3 CPU-s total): dasd (Duet Activity Scheduler, 30.1 s), WallpaperAgent/WallpaperAerialsExtension (9.1 s), mobileassetd (OTA assets, 4.1 s), axassetsd (accessibility voices, 3.3 s), eligibilityd (2.7 s)
dis $D com.apple.dasd com.apple.mobileassetd com.apple.eligibilityd
dis $U com.apple.wallpaper.agent com.apple.accessibility.axassetsd
# the lists become the two disabled plists in one write each; existing labels keep their true/false (launchd's own entries, an older prep's), ours are set true
mkplist() { f=$1; shift; { [ -s $f ] && plutil -convert xml1 -o - $f 2>/dev/null; } | /usr/bin/perl -e 'my %v; local $/; my $c = <STDIN> // ""; while ($c =~ m{<key>([^<]*)</key>\s*<(true|false)/>}g) { $v{$1} = $2 } $v{$_} = "true" for @ARGV; print qq{<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n}; print "<key>$_</key><$v{$_}/>\n" for sort keys %v; print "</dict></plist>\n"' "$@" > $f.new && mv $f.new $f; }
mkplist $D "${DL[@]}"; mkplist $U "${UL[@]}"
touch /private/var/db/xnu-wasm-prep-v4
echo multi-user prep done
