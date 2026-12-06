#!/bin/bash
# Build Apple's MIG compiler (migcom, from apple-oss-distributions/bootstrap_cmds)
# on Linux, plus flex if the host has none (bison is needed).
# Usage: tools/migcom/build.sh XNU_SRC WORKDIR   -> WORKDIR/migcom
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
X=$1; W=$2; mkdir -p "$W"; cd "$W"
BOOTSTRAP_CMDS_REV=${BOOTSTRAP_CMDS_REV:-main}
[ -d bc ] || git clone -q --depth 1 https://github.com/apple-oss-distributions/bootstrap_cmds bc
FLEX=$(command -v flex || true)
if [ -z "$FLEX" ]; then
  [ -x flexi/bin/flex ] || {
    curl -sL -o flex.tgz https://github.com/westes/flex/releases/download/v2.6.4/flex-2.6.4.tar.gz
    tar xzf flex.tgz && (cd flex-2.6.4 && ./configure -q --prefix="$W/flexi" CFLAGS="-O2 -D_GNU_SOURCE" >/dev/null && make -s -j"$(getconf _NPROCESSORS_ONLN)" >/dev/null && make -s install >/dev/null)
  }
  FLEX=$W/flexi/bin/flex
fi
M=bc/migcom.tproj
mkdir -p shim/mach
cp "$HERE"/mach/*.h shim/mach/
# mach/message.h: XNU's own, without its includes, over a few typedefs (constants are all migcom needs)
{ cat "$HERE/message_prelude.h"; sed -E '/^#include/d; /^#pragma pack/d' "$X/osfmk/mach/message.h"; } > shim/mach/message.h
bison -d -o parser.c $M/parser.y
"$FLEX" -o lexxer.c $M/lexxer.l
cp parser.h y.tab.h
# handler.c is dead code (not in the Xcode project)
cc -std=gnu17 -O1 -w -D_GNU_SOURCE -include "$HERE/compat.h" -I$M -I. -Ishim -o migcom \
  $M/{error,global,header,mig,routine,server,statement,string,type,user,utils}.c parser.c lexxer.c
echo "built $W/migcom"
