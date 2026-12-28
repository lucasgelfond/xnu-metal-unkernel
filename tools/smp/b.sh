#!/bin/bash
# b.sh CPUS WORKLOAD LOG [ENV=...]: single-user boot of the SMP kernel
S=/private/tmp/claude-501/-Users-$USER-Projects-xnu-wasm/d3fb89aa-9a4c-41ed-a828-e1279feec5af/scratchpad/smp
export PATH=$HOME/.nvm/versions/node/v24.22.1/bin:$PATH; cd $HOME/Projects/xnu-wasm/work/smp-tree
C=$1; W=$2; L=$3; shift 3
env XNU_CPUS=$C XNU_KW_STATS=1 XNU_BOOTARGS="-s ${BA:-}" XNU_TIMEOUT=${TMO:-60} XNU_DISK_RO=1 "$@" perl -e 'alarm shift; exec @ARGV' $((${TMO:-60}+15)) node tools/xnu-node/run.ts ${K:-$S/k1}/shared/xnu.wasm --boot --disk ${IMG:-../smp-cli.img} --input ${IN:-../perf/$W-in.txt} > $L 2>&1; rc=$?
echo "rc $rc $(grep -a -E 'input done|stopped after' $L | head -2) $(grep -a '\[host\] CPU' $L | head -1)"; grep -a -n -E "panic\(|cpu . online|smp:|Error" $L | grep -v gPanic | head -${NL:-8} | cut -c1-260
