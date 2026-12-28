// SPDX-License-Identifier: GPL-2.0-or-later
// chrome.ts: the harness in headless Chromium (a Worker), jobs as JSON lines on stdin:
//   {h, elf, rec, args, aot (flags), noaot, nojit, counter}   paths absolute; rec: record.ts's file
// One JSON line each on stdout, with the renderer's instructions and cycles (proc_pid_rusage). JSFLAGS=... for V8.
import http from 'node:http'; import fs from 'node:fs'; import { execFileSync } from 'node:child_process'; import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { load, spec, pack } from './rec.ts';
declare var w: any;
const here = new URL('.', import.meta.url).pathname, root = new URL('../../', import.meta.url).pathname;
const { chromium } = createRequire(root + 'tests/browser/package.json')('playwright-core');
const specs = new Map();
const specOf = (f, elf) => { const k = f + elf; if (!specs.has(k)) { const im = fs.readFileSync(elf); specs.set(k, Buffer.from(pack(spec(load(f), Number(im.readBigUInt64LE(24)))).buffer)); } return specs.get(k); };
const hostFile = process.env.JITHOST ?? root + 'work/kwemu-aot/test/kwemu-jit-host.mjs';
const worker = `globalThis.process={env:{},hrtime:{bigint:()=>BigInt(Math.round(performance.now()*1e6))}};
const {createJitHost}=await import('/jithost.mjs');
onmessage=async(ev)=>{ const j=ev.data; try{
 const get=async(p)=>new Uint8Array(await (await fetch(p)).arrayBuffer());
 const module=await WebAssembly.compile(await get('/f?'+j.h)); const jit=createJitHost({available:!j.nojit,mem32:!!j.mem32}); let mem,ex; const dec=new TextDecoder(); let out='';
 const inst=await WebAssembly.instantiate(module,{unkernel:jit.imports,env:{host_write:(fd,p,l)=>{out+=dec.decode(new Uint8Array(mem.buffer,Number(p),Number(l)).slice())},host_now_ns:()=>performance.now()*1e6}});
 ex=inst.exports; mem=ex.memory; jit.attach(ex);
 const image=await get('/f?'+j.elf), ab=new TextEncoder().encode([j.elf,...(j.args??[])].join('\\0')+'\\0'), at=(image.length+ab.length+7)&~7;
 const sp=j.rec&&!j.noaot?await get('/s?'+j.rec+'&'+j.elf):null;
 const ptr=Number(ex.kwh_buf(BigInt(at+(sp?sp.length:0)))); const u=new Uint8Array(mem.buffer); u.set(image,ptr); u.set(ab,ptr+image.length); if(sp){u.set(sp,ptr+at); ex.kwh_aot_flags(j.aot??0);}
 const t=performance.now(); const st=ex.kwh_run(BigInt(image.length),BigInt(ab.length),1|(sp?32:0)|(j.counter?8:0)|((j.aot??0)&1?64:0));
 postMessage({out,st,ms:performance.now()-t,tm:jit.stats.aot?{module:jit.stats.aot.moduleMs,instance:jit.stats.aot.instanceMs,bytes:jit.stats.aot.bytes.length}:{},compiles:jit.stats.compiles,bytes:jit.stats.bytes,errors:jit.stats.errors.slice(0,3)});
}catch(e){postMessage({out:'ERR '+e.message+'\\n'+e.stack,st:-1})} };
postMessage('ready');`;
const srv = http.createServer((q, r) => {
  const H = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cache-Control': 'no-store' };
  const send = (t, b) => { r.writeHead(200, { ...H, 'Content-Type': t }); r.end(b); };
  if (q.url === '/') return send('text/html', '<!doctype html><title>b</title>');
  if (q.url === '/w.mjs') return send('text/javascript', worker);
  if (q.url === '/jithost.mjs') return send('text/javascript', fs.readFileSync(hostFile));
  if (q.url.startsWith('/f?')) return send('application/octet-stream', fs.readFileSync(decodeURIComponent(q.url.slice(3))));
  if (q.url.startsWith('/s?')) { const [a, b] = decodeURIComponent(q.url.slice(3)).split('&'); return send('application/octet-stream', specOf(a, b)); }
  r.writeHead(404, H); r.end();
});
await new Promise<void>((k) => { srv.listen(0, '127.0.0.1', k); }); const port = (srv.address() as AddressInfo).port;
const br = await chromium.launch({ headless: true, args: process.env.JSFLAGS ? ['--js-flags=' + process.env.JSFLAGS] : [] });
console.error('chromium', br.version(), process.env.JSFLAGS ?? '');
const ruPy = `import ctypes,sys
b=(ctypes.c_uint64*64)(); l=ctypes.CDLL('/usr/lib/libproc.dylib'); r=l.proc_pid_rusage(int(sys.argv[1]),4,ctypes.byref(b)); v=list(b); print('%d %d %d'%(v[31],v[32],v[7]) if r==0 else '0 0 0')`;
const ru = (pid) => execFileSync('python3', ['-c', ruPy, String(pid)]).toString().trim().split(' ').map(Number);
const kids = () => { const ps = execFileSync('ps', ['-Ao', 'pid,ppid,command']).toString().split('\n').map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean).map((m): [number, number, string] => [+m[1], +m[2], m[3]]); const d = new Set([process.pid]); for (let i = 0; i < 5; i++) for (const x of ps) if (d.has(x[1])) d.add(x[0]); return ps.filter((x) => d.has(x[0]) && /--type=renderer/.test(x[2])).map((x) => x[0]); };
for (const j of fs.readFileSync(0, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))) {
  const ctx = await br.newContext(), pg = await ctx.newPage(); await pg.goto(`http://127.0.0.1:${port}/`);
  await pg.evaluate(() => new Promise((k) => { globalThis.w = new Worker('/w.mjs', { type: 'module' }); w.onmessage = (e) => k(e.data); w.onerror = (e) => k('werr ' + e.message); }));
  const p = kids(), a = p.map((x) => [x, ...ru(x)]);
  const r = await pg.evaluate((j) => new Promise((k) => { w.onmessage = (e) => k(e.data); w.postMessage(j); }), j);
  let ins = 0, cyc = 0, rss = 0; for (const [x, i, c] of a) { const y = ru(x); ins += y[0] - i; cyc += y[1] - c; rss = Math.max(rss, y[2]); }
  console.log(JSON.stringify({ ...j, ...r, ins, cyc, rss })); await ctx.close();
}
await br.close(); srv.close();
