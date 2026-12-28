#!/bin/bash
# quick.sh: the ~2 minute proxy benchmark (docs/quick-bench.md). Takes the machine's timing lock, then runs quick.ts.
#   tools/bench/quick.sh --kernel DIR [--cpus 4]          one run, one JSON line
#   tools/bench/quick.sh --ab DIR_A DIR_B [-n 3] [--no-warmup]   one discarded warm-up, then A B B A A B, medians and spreads
# DIR: a kernel's shared/ dir (xnu.wasm xnu-cpu.wasm kwemu.wasm kwemu-cpu.wasm), e.g. work/site-smp/shared.
# QUICK_SECS: the lock's timeout for the whole call (default 2400). QUICK_NOLOCK=1: the caller holds the lock already.
D=$(cd "$(dirname "$0")" && pwd)
MAIN=$(cd "$D/../.." && cd "$(git rev-parse --git-common-dir)/.." && pwd)   # lock.sh must be the main checkout's (the lock lives in its work/)
export PATH=/opt/homebrew/opt/node@24/bin:$PATH
free=$(df -g / | awk 'NR==2{print $4}'); [ "$free" -gt 15 ] || { echo "quick.sh: only $free GiB free on /" >&2; exit 1; }
if [ -n "${QUICK_NOLOCK:-}" ]; then exec node "$D/quick.ts" "$@"; fi
exec "$MAIN/tools/bench/lock.sh" run quick-bench "${QUICK_SECS:-2400}" -- node "$D/quick.ts" "$@"
