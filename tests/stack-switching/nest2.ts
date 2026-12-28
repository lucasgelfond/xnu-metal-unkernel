import fs from 'node:fs';
// kernel-like: a fresh fiber is started from INSIDE the Suspending handler of another fiber (JS frame -> promising export -> new stack)
const F = 2000, N = 5; const waiters = new Array(F); let started = 1, live = F, sw = 0, run;
const doneP = [];
const imp = { env: { yield: new (WebAssembly as any).Suspending((id) => { const i = Number(id); const p = new Promise((r) => { waiters[i] = r; }); sw++;
  if (started < F) { const j = started++; queueMicrotask(() => doneP.push(run(BigInt(j), N, 4).then(() => { live--; wake((j + 1) % F); }))); }   // start a fresh fiber from the handler (runs until its first yield)
  else wake((i + 1) % F);
  return p; }) } };
function wake(j) { for (let k = 0; k < F; k++) { const w = waiters[(j + k) % F]; if (w) { waiters[(j + k) % F] = null; w(0n); return; } } }
const { instance } = await WebAssembly.instantiate(fs.readFileSync('fib.wasm'), imp); run = (WebAssembly as any).promising(instance.exports.run);
const t = performance.now(); doneP.push(run(0n, N, 4).then(() => { live--; wake(1); }));
await new Promise<void>((r) => { const iv = setInterval(() => { if (live === 0 || performance.now() - t > 5000) { clearInterval(iv); r(); } }, 5); });
console.log(process.version, 'fibers', F, 'finished', F - live, 'switches', sw, 'ms', (performance.now() - t).toFixed(0));
