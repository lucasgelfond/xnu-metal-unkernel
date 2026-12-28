// ceil.ts HARNESS TRACE SPEC FLAGS [PASSES] ; env FLATBITS, MEM32
import fs from 'node:fs'; import { replay } from './rc.ts';
const [hp, tf, sf, fl, np] = process.argv.slice(2);
const { createJitHost } = await import(`${process.env.HOME}/Projects/xnu-wasm/work/ceiling/kw/test/kwemu-jit-host.mjs`);
const jit = createJitHost({ available: true, aotPre: true, splatCheck: false, mem32: !!process.env.MEM32 }); let mem;
const inst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(hp)), { unkernel: jit.imports, env: { host_write: (fd,p,l)=>process.stderr.write(Buffer.from(mem.buffer,Number(p),Number(l))), host_now_ns: () => Number(process.hrtime.bigint()) } });
const ex: any = inst.exports; mem = ex.memory; jit.attach(ex);
if (process.env.DMLEN) ex.kwh_rdm(BigInt(process.env.DMLO), BigInt(process.env.DMLEN));
if (process.env.FLATBITS) ex.kwh_rflat(Number(process.env.FLATBITS));
import { execFileSync } from 'node:child_process';
const py = `import ctypes,sys
b=(ctypes.c_uint64*64)(); l=ctypes.CDLL('/usr/lib/libproc.dylib'); r=l.proc_pid_rusage(int(sys.argv[1]),4,ctypes.byref(b)); v=list(b); print('%d %d'%(v[31],v[32]))`;
const ru = () => execFileSync('python3', ['-c', py, String(process.pid)]).toString().trim().split(' ').map(Number);
let cprev = new Array(20).fill(0);
const trace = new Uint8Array(fs.readFileSync(tf)), spec = sf !== '-' ? new Uint8Array(fs.readFileSync(sf)) : null; const out = [];
for (let k = 0; k < Number(np ?? 3); k++) {
  const u0 = ru(); const r = replay(ex, mem, trace, { spec: k ? null : spec, again: !!(k && spec), flags: Number(fl), idx: BigInt, lax: !!process.env.LAX, max: Number(process.env.MAX ?? Infinity) });
  const u1 = ru(); if (process.env.RU) out.push(`[host insn/guest ${((u1[0]-u0[0])/(r.got??r.insns)).toFixed(1)} /raw, hinsn ${(u1[0]-u0[0])/1e6|0}M, ipc ${((u1[0]-u0[0])/(u1[1]-u0[1])).toFixed(2)}]`);
  if (r.firstDiv!==undefined) out.push('firstDiv '+r.firstDiv+'/'+r.slices); out.push(`${(r.ms*1e6/(r.got??r.insns)).toFixed(2)}${r.nbad!==undefined?` (diverged slices ${r.nbad}/${r.slices}, insns ${(r.got/r.insns).toFixed(3)})`:''}${r.bad ? ' BAD ' + r.bad.slice(0,100) : ''}`);
  if (process.env.CNT) { const cur = Array.from(new BigUint64Array(ex.memory.buffer, Number(ex.kwh_rcnt()), 20), Number); const d = cur.map((v,i)=>v-cprev[i]); cprev = cur; const nm=['insns','tlbLookups','-','accesses','storeRegs','loadRegs','guards','indLookups','calls','rets','tails','brInd','truthOps','fnEntries','afterCall','flagPacks','blocks']; const ins=d[0]; console.log('pass',k,'guest insns',(ins/1e6).toFixed(1)+'M', nm.map((n,i)=>n==='-'||n==='insns'?'':`${n}=${(d[i]/ins).toFixed(4)}`).filter(Boolean).join(' '), 'helpers', JSON.stringify(r.counters)); }
  if (r.bad) break;
  if (k===0 && r.module) out.push(`[mod ${(r.module/1e6).toFixed(1)}MB]`);
}
if (process.env.DUMP && jit.stats.aot) fs.writeFileSync(process.env.DUMP, jit.stats.aot.bytes);
if (process.env.RU) out.push('fast-validates '+new BigUint64Array(mem.buffer, Number(ex.kwh_rmix(2)), 1)[0]);
if (jit.stats.errors.length) out.push(jit.stats.errors[0]);
console.log(`${tf.split('/').pop()} flags=${fl} flat=${process.env.FLATBITS??0}: ns/insn ${out.join(' | ')}`);
