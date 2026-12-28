import fs from 'node:fs';
for (const l of fs.readFileSync(process.argv[2]||'chrome.out','utf8').split('\n')) { if (l[0]!=='{') { if(l[0]==='#') console.log(l); continue; } const j=JSON.parse(l); if(!j.res){console.log(j.tag,j.err);continue}
 console.log(j.tag.padEnd(7), j.trace.split('/').pop().padEnd(9), j.res.map(r=>`${(r.ms*1e6/r.insns).toFixed(2)} ns${r.bad?' BAD':''}`).join(' | '), 'compiles',j.compiles,'jitMB',(j.jitBytes/1e6).toFixed(1)); }
