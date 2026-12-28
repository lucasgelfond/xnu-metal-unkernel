#!/bin/bash
# desk.sh CPUS LOG [K]: a warm desktop boot in Node (isa-warm18 clone, 4 GiB, GPU); CPUS 0: bi-d19
S=/private/tmp/claude-501/-Users-$USER-Projects-xnu-wasm/d3fb89aa-9a4c-41ed-a828-e1279feec5af/scratchpad/smp; R=$HOME/Projects/xnu-wasm
export PATH=$HOME/.nvm/versions/node/v24.22.1/bin:$PATH; cd $R/work/smp-tree; I=$R/work/smp-desk-$1.img; rm -f "$I"; cp -c $R/work/isa-warm18.img $I
X=${K:-$S/k4}/shared/xnu.wasm; [ $1 = 0 ] && X=$R/work/bi-d19/xnu.wasm
env $([ $1 = 0 ] || echo XNU_CPUS=$1) XNU_STATS_MS=20000 XNU_KW_STATS=1 XNU_GPU=1 XNU_WEBGPU_PKG=$R/work/gpu-node/node_modules/ XNU_AIRWGSL=$R/work/m2w/target-js/wasm32-unknown-unknown/release/airwgsl_js.wasm XNU_GPU_CACHE=$S/cache-m XNU_DRAM_MIB=4096 XNU_TIMEOUT=${TMO:-900} XNU_FB=$2.png XNU_FB_MS=5000 XNU_BOOTARGS=-disable_aslr \
 perl -e 'alarm shift; exec @ARGV' $((${TMO:-900}+30)) node tools/xnu-node/run.ts $X --boot --disk $I --input $S/in-d.txt > $2 2>&1
echo "rc $?"; rm -f "$I"
