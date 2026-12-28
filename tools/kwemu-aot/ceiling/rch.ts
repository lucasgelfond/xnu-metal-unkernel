// SPDX-License-Identifier: GPL-2.0-or-later
// replay-chrome.mjs: trace replays in Chrome (Playwright channel CHANNEL, default 'chrome'; HEADED=1 for a window), in a Worker. Jobs as JSON lines on stdin: {h, trace, spec, aot, nojit, mem32, repeat}
// (paths absolute). One JSON line each: per repetition ms, ns per instruction, the first difference if any; the renderer's instructions and cycles.
import http from 'node:http'; import fs from 'node:fs'; import { execFileSync } from 'node:child_process'; import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
declare var w: any;
const root = `${process.env.HOME}/Projects/xnu-wasm/`, here = `${process.env.HOME}/Projects/xnu-wasm/work/ceiling/`, cur = { host: '' };
const { chromium } = createRequire(root + 'tests/browser/package.json')('playwright-core');
const worker = `globalThis.process={env:{},hrtime:{bigint:()=>BigInt(Math.round(performance.now()*1e6))}};
const {createJitHost}=await import('/jithost.mjs'), {replay}=await import('/core.mjs');
onmessage=async(ev)=>{const j=ev.data; process.env=j.env||{}; try{ const get=async(p)=>new Uint8Array(await (await fetch('/f?'+p)).arrayBuffer());
 const jit=createJitHost({available:!j.nojit,mem32:!!j.mem32,aotPre:!!j.pre,splatCheck:false,...(j.jit??{})}); let mem; const inst=await WebAssembly.instantiate(await WebAssembly.compile(await get(j.h)),{unkernel:jit.imports,env:{host_write:()=>{},host_now_ns:()=>performance.now()*1e6}});
 const ex=inst.exports; mem=ex.memory; jit.attach(ex); if(j.env&&j.env.FLATBITS) ex.kwh_rflat(Number(j.env.FLATBITS)); if(j.env&&j.env.DMLEN) ex.kwh_rdm(BigInt(j.env.DMLO),BigInt(j.env.DMLEN)); const trace=await get(j.trace), spec=j.spec?await get(j.spec):null, res=[];
 for(let k=0;k<(j.repeat??1);k++){ const r=replay(ex,mem,trace,{spec:k?null:spec,again:!!(k&&spec),flags:j.aot??20,idx:BigInt,lax:!!j.lax,max:j.max??Infinity}); res.push(r); if(r.bad) break; }
 postMessage({res:res.map(r=>({...r,got:r.got,nbad:r.nbad})),compiles:jit.stats.compiles,jitBytes:jit.stats.bytes,aotStats:jit.stats.aot?{moduleMs:jit.stats.aot.moduleMs,preMs:jit.stats.aot.preMs,bytes:jit.stats.aot.bytes.length}:null,errors:jit.stats.errors.slice(0,3)});
}catch(e){postMessage({err:e.message+e.stack})}}; postMessage('ready')`;
const srv = http.createServer((q, r) => { const H = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cache-Control': 'no-store' }, send = (t, b) => { r.writeHead(200, { ...H, 'Content-Type': t }); r.end(b); };
  if (q.url === '/') return send('text/html', '<!doctype html>'); if (q.url === '/w.mjs') return send('text/javascript', worker);
  if (q.url === '/core.mjs') return send('text/javascript', fs.readFileSync(here + 'rc.ts')); if (q.url === '/merge.mjs') return send('text/javascript', fs.readFileSync(here + 'merge.mjs'));
  if (q.url === '/wasm-ops.mjs') return send('text/javascript', fs.readFileSync(new URL('wasm-ops.mjs', 'file://' + (cur.host)).pathname)); 
  if (q.url === '/jithost.mjs') return send('text/javascript', fs.readFileSync(cur.host, 'utf8').replace(/^import \{ writeFileSync.*$/m, ''));
  if (q.url.startsWith('/f?')) return send('application/octet-stream', fs.readFileSync(decodeURIComponent(q.url.slice(3)))); r.writeHead(404, H); r.end(); });
await new Promise<void>((k) => { srv.listen(0, '127.0.0.1', k); }); const br = await chromium.launch({ channel: process.env.CHANNEL ?? 'chrome', headless: !process.env.HEADED, args: process.env.JSFLAGS ? ['--js-flags=' + process.env.JSFLAGS] : [] }); console.error(process.env.CHANNEL ?? 'chrome', br.version(), process.env.HEADED ? 'headed' : 'headless');
const py = `import ctypes,sys
b=(ctypes.c_uint64*64)(); l=ctypes.CDLL('/usr/lib/libproc.dylib'); r=l.proc_pid_rusage(int(sys.argv[1]),4,ctypes.byref(b)); v=list(b); print('%d %d %d'%(v[31],v[32],v[7]) if r==0 else '0 0 0')`;
const ru = (p) => execFileSync('python3', ['-c', py, String(p)]).toString().trim().split(' ').map(Number);
const kids = () => { const ps = execFileSync('ps', ['-Ao', 'pid,ppid,command']).toString().split('\n').map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean).map((m): [number, number, string] => [+m[1], +m[2], m[3]]); const d = new Set([process.pid]); for (let i = 0; i < 5; i++) for (const x of ps) if (d.has(x[1])) d.add(x[0]); return ps.filter((x) => d.has(x[0]) && /--type=renderer/.test(x[2])).map((x) => x[0]); };
for (const j of fs.readFileSync(0, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))) {
  cur.host = j.host ?? process.env.JITHOST ?? root + 'work/kwemu-aotp/test/kwemu-jit-host.mjs'; const ctx = await br.newContext(), pg = await ctx.newPage(); await pg.goto(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/`);
  const up = await pg.evaluate(() => new Promise((k) => { globalThis.w = new Worker('/w.mjs', { type: 'module' }); w.onmessage = () => k('ok'); w.onerror = (e) => k('worker failed to load: ' + e.message); }));
  if (up !== 'ok') { console.log(JSON.stringify({ ...j, err: up })); await ctx.close(); continue; }
  cur.host = j.host ?? process.env.JITHOST ?? root + 'work/kwemu-aotp/test/kwemu-jit-host.mjs'; const p = kids(), a = p.map((x) => [x, ...ru(x)]);
  const r = await pg.evaluate((j) => new Promise((k) => { w.onmessage = (e) => k(e.data); w.onerror = (e) => k({ err: 'worker: ' + e.message }); w.postMessage(j); setTimeout(() => k({ err: 'timeout' }), 1800000); }), j);
  let ins = 0, cyc = 0, rss = 0; for (const [x, i, c] of a) { const y = ru(x); ins += y[0] - i; cyc += y[1] - c; rss = Math.max(rss, y[2]); }
  console.log(JSON.stringify({ ...j, ...r, ins, cyc, rss })); await ctx.close();
}
await br.close(); srv.close();
