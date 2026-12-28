import fs from 'node:fs'; import { replay } from '../replay-core.ts';
const [hp, tf] = process.argv.slice(2);
const { createJitHost } = await import(`${process.env.HOME}/Projects/xnu-wasm/work/ceiling/kw/test/kwemu-jit-host.mjs`);
const jit = createJitHost({ available: false, splatCheck: false }); let mem;
const inst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(hp)), { unkernel: jit.imports, env: { host_write: () => {}, host_now_ns: () => Number(process.hrtime.bigint()) } });
const ex: any = inst.exports; mem = ex.memory; jit.attach(ex);
const r = replay(ex, mem, new Uint8Array(fs.readFileSync(tf)), { ref: true, flags: 20, idx: BigInt, max: Number(process.env.MAX ?? Infinity) });
const m = Array.from(new BigUint64Array(mem.buffer, Number(ex.kwh_rmix(0)), 16), Number); const n = m[0];
const names = ['total','load','store','indirect(BR/BLR/RET)','direct B/BL','bcond/cbz/tbz','flag-setter','flag-reader(csel/adc/ccmp)','simd/fp','calls(BL/BLR)','ret','alu-other'];
console.log(tf.split('/').pop(), r.bad ?? 'equal', (n/1e6).toFixed(1)+'M');
names.forEach((x,i)=>console.log(x.padEnd(28),(100*m[i]/n).toFixed(2)+'%'));
const mm = Array.from(new BigUint64Array(mem.buffer, Number(ex.kwh_rmix(1)), 8192), Number);
const tot = [0,0]; for (let i=0;i<8192;i++) tot[i>>12]+=mm[i];
console.log('mem accesses (load,store) per insn', (tot[0]/n).toFixed(3), (tot[1]/n).toFixed(3));
const rows=[]; for (let i=0;i<8192;i++) if (mm[i]) rows.push([i>>12?'S':'L', ((i&4095)*0x10000000).toString(16), mm[i]]);
rows.sort((a,b)=>b[2]-a[2]); const all=tot[0]+tot[1]; let cum=0;
for (const r of rows.slice(0,12)) { cum+=r[2]; console.log(r[0], '0x'+r[1], (100*r[2]/all).toFixed(1)+'%'); }
