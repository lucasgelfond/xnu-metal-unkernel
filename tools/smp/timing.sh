#!/bin/bash
# interleaved: rounds of d19, smp 1, 2, 4; T lines: p, 4p, f, 4f (real user sys)
S=/private/tmp/claude-501/-Users-$USER-Projects-xnu-wasm/d3fb89aa-9a4c-41ed-a828-e1279feec5af/scratchpad/smp
export PATH=$HOME/.nvm/versions/node/v24.22.1/bin:$PATH; cd $HOME/Projects/xnu-wasm/work/smp-tree; O=$1
for r in $(seq 1 $2); do for c in 0 1 2 4; do
  l=$(sysctl -n vm.loadavg | awk '{print $2}')
  if [ $c = 0 ]; then XNU_BOOTARGS=-s XNU_TIMEOUT=100 XNU_DISK_RO=1 perl -e 'alarm 120; exec @ARGV' node tools/xnu-node/run.ts ../bi-d19/xnu.wasm --boot --disk ../smp-cli.img --input $S/in-t.txt > $S/runs/t.log 2>&1
  else IN=$S/in-t.txt TMO=100 K=${K:-$S/k3} $S/b.sh $c x $S/runs/t.log > /dev/null 2>&1; fi
  echo "r$r cpus $c load $l $(grep -a '^T ' $S/runs/t.log | awk '{printf "%s ", $2}') done $(grep -a -c 'end-of-script$' $S/runs/t.log) bad $(grep -a -c 'panic(\|crash: pid' $S/runs/t.log)" >> $O
done; done; echo finished >> $O
