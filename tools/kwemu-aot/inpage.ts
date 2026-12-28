// SPDX-License-Identifier: GPL-2.0-or-later
// inpage.ts HARNESS32.wasm SPEC...: the cost of translating in a Worker of a page (headless Chromium): per batch of functions,
// translate (our translator in wasm, warm), new WebAssembly.Module, then in another Worker: instantiate and the first call of each
// function (Liftoff; the call returns at once: no budget), with and without first calls in the translating Worker.
import http from 'node:http'; import fs from 'node:fs'; import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
const root = new URL('../../', import.meta.url).pathname; const { chromium } = createRequire(root + 'tests/browser/package.json')('playwright-core');
const [hp, ...specs] = process.argv.slice(2);
const common = `const mk=(shared)=>({mem:new WebAssembly.Memory({initial:1400}),table:new WebAssembly.Table({element:'anyfunc',initial:4096}),aot:new WebAssembly.Table({element:'anyfunc',initial:40000})});
const inst=(m,e)=>new WebAssembly.Instance(m,{env:{memory:e.mem,table:e.table,aot:e.aot,base:new WebAssembly.Global({value:'i64'},0n)}});
const callAll=(i,n)=>{const t=performance.now(); for(let k=0;k<n;k++) i.exports.f(0n,0n,(1n<<32n)|BigInt(k+1),0n); return performance.now()-t};`;
const tw = common + `globalThis.process={env:{},hrtime:{bigint:()=>0n}}; const {createJitHost}=await import('/jithost.mjs'); let ex,mem; const jit=createJitHost({mem32:true}); let got; jit.imports.kw_host_aot=(p,l)=>{got=new Uint8Array(mem.buffer,Number(p),Number(l)).slice();return 0}; jit.imports.kw_host_aot_base=()=>1;
const i=await WebAssembly.instantiate(await WebAssembly.compile(await (await fetch('/h')).arrayBuffer()),{unkernel:jit.imports,env:{host_write:()=>{},host_now_ns:()=>performance.now()*1e6}}); ex=i.exports;mem=ex.memory;jit.attach(ex);
onmessage=async(ev)=>{try{const {spec,warm,first,count}=ev.data; const ab=await (await fetch('/s?'+spec)).arrayBuffer(), pb=new Uint8Array((ab.byteLength+7)&~7); pb.set(new Uint8Array(ab)); const s=new BigUint64Array(pb.buffer); let p=0; const n=Number(s[0]),ents=s.slice(1,1+n); p=1+n; const na=Number(s[p]); p+=1+na; const rest=s.slice(p);
 const sub=ents.slice(first,first+count); const q=new BigUint64Array(1+sub.length+1+rest.length); q[0]=BigInt(sub.length); q.set(sub,1); q[1+sub.length]=0n; q.set(rest,2+sub.length);
 const ptr=Number(ex.kwh_buf(1n)); let tr=[]; for(let r=0;r<3;r++){ new Uint8Array(mem.buffer,ptr+4096,q.byteLength).set(new Uint8Array(q.buffer)); const t=performance.now(); ex.kwh_aot_scan(4096n,(20|1<<30|1<<29)>>>0); tr.push(performance.now()-t)}
 const st=Array.from(new BigUint64Array(mem.buffer,ptr,8),Number);
 const t0=performance.now(); const m=new WebAssembly.Module(got); const t1=performance.now(); let w=0; if(warm){const e=mk();w=callAll(inst(m,e),sub.length)}
 postMessage({m,count:sub.length,tr,module:t1-t0,bytes:got.length,insns:st[0],warm:w,sent:performance.timeOrigin+performance.now()})}catch(e){console.log(e.stack)}}; postMessage('ready')`;
const mw = common + `onmessage=(ev)=>{try{const {m,count,sent}=ev.data; const at=performance.timeOrigin+performance.now(); const e=mk(); const t=performance.now(); const i=inst(m,e); const t1=performance.now(); const a=callAll(i,count),b=callAll(i,count); postMessage({post:at-sent,instance:t1-t,first:a,second:b})}catch(e){console.log(e.stack)}}; postMessage('ready')`;
const srv = http.createServer((q, r) => { const H = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' }, send = (t, b) => { r.writeHead(200, { ...H, 'Content-Type': t }); r.end(b); };
  if (q.url === '/') return send('text/html', '<!doctype html>'); if (q.url === '/t.mjs') return send('text/javascript', tw); if (q.url === '/m.mjs') return send('text/javascript', mw);
  if (q.url === '/jithost.mjs') return send('text/javascript', fs.readFileSync(root + 'work/kwemu-aot/test/kwemu-jit-host.mjs')); if (q.url === '/h') return send('application/wasm', fs.readFileSync(hp)); if (q.url.startsWith('/s?')) return send('application/octet-stream', fs.readFileSync(decodeURIComponent(q.url.slice(3)))); r.writeHead(404); r.end(); });
await new Promise<void>((k) => { srv.listen(0, '127.0.0.1', k); }); const br = await chromium.launch({ headless: true }); console.log('chromium', br.version());
for (const spec of specs) for (const [first, count] of [[0, 1], [10, 10], [100, 100], [200, 1000]]) for (const warm of [false, true]) {
  const ctx = await br.newContext(), pg = await ctx.newPage(); pg.on('pageerror', (e) => console.log('page', e.message)); pg.on('console', (m) => console.log('console', m.text())); await pg.goto(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/`);
  const r = await pg.evaluate(async (j) => { const W = (u) => new Promise<any>((k) => { const w = new Worker(u, { type: 'module' }); w.onmessage = () => k(w); w.onerror = (e) => k(null); }); const t = await W('/t.mjs'), m = await W('/m.mjs'); const x = await new Promise<any>((k) => { t.onmessage = (e) => k(e.data); t.postMessage(j); }); const y = await new Promise<any>((k) => { m.onmessage = (e) => k(e.data); m.postMessage({ m: x.m, count: x.count, sent: performance.timeOrigin + performance.now() }); }); delete x.m; return { ...x, ...y }; }, { spec, warm, first, count });
  const f = (x) => x.toFixed(2); console.log(`${spec.split('/').pop()} ${r.count} functions, ${r.insns} insns, ${r.bytes} bytes; translate ${r.tr.map(f).join('/')} ms; Module ${f(r.module)}; first calls in the translating worker ${warm ? f(r.warm) : '-'}; posted ${f(r.post)}; in the other: instance ${f(r.instance)}, first calls ${f(r.first)}, second ${f(r.second)} ms`);
  await ctx.close();
}
await br.close(); srv.close();
