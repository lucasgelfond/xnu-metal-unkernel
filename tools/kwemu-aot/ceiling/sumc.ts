import fs from 'node:fs';
for (const f of process.argv.slice(2)) for (const l of fs.readFileSync(f,'utf8').split('\n')) {
  if (!l.startsWith('{')) { if (l.startsWith('#')) console.log(l); continue; } const j=JSON.parse(l);
  if (j.err) { console.log(j.tag, j.trace.split('/').pop(), 'ERR', j.err.slice(0,200)); continue; }
  const ps=(j.res??[]).map(r=>`${(r.ms*1e6/(r.got??r.insns)).toFixed(2)}${r.bad?' BAD':''}`).join(' | ');
  console.log(`${(j.tag??'').padEnd(14)} ${j.trace.split('/').pop().padEnd(9)} ns/insn per pass: ${ps}; host insn/guest (all passes) ${(j.ins/((j.res??[]).reduce((a,r)=>a+(r.got??r.insns),0))).toFixed(1)}; ipc ${(j.ins/j.cyc).toFixed(2)}`);
}
