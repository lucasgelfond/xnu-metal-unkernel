#!/bin/bash
# Console input lines (for run.ts --input) that recreate host files in the
# guest: a tar of the given absolute paths, base64 in short echo lines (long
# console lines get garbled in multi-user; heredocs do not work with --input),
# then untarred at /. The guest's / must be writable (mount -uw / first).
#   tools/xnu-node/inject-lines.sh /System/Library/Frameworks/Security.framework/Versions/A/Resources/*.mdsinfo >> work/x.txt
set -euo pipefail
echo "rm -f /tmp/inject.b64"
tar -czf - --no-mac-metadata -C / "${@#/}" 2>/dev/null | base64 -b 72 | sed "s|^|echo |; s|\$| >> /tmp/inject.b64|"
echo "base64 -D -i /tmp/inject.b64 | tar -xzf - -C / && echo injected $# files"
