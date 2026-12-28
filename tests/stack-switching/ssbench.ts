// Runs in Node (>=24) and in a page. ssbench(bytes) -> results
async function ssbench(B, opt = Object.assign({})) {
  const R = Object.assign({}), WA = Object.assign(WebAssembly);
  const hr = () => performance.now();
  R.features = { Suspending: typeof WA.Suspending, promising: typeof WA.promising, Tag: typeof WA.Tag, JSTag: typeof WA.JSTag, Exception: typeof WA.Exception };
  const bytes = (k) => new Uint8Array(B[k]);
  // ---------- JSPI fibers (symmetric switch through a promise per fiber) ----------
  async function jspi(F, N, depth) {
    let starting = true; const waiters = new Array(F), done = new Array(F).fill(false); let live = F, switches = 0;
    const next = (id) => { for (let k = 1; k <= F; k++) { const j = (id + k) % F; if (!done[j]) return j; } return -1; };
    const imp = { env: { yield: new WA.Suspending((id) => { const i = Number(id); const p = new Promise((r) => { waiters[i] = r; }); const j = next(i); if (starting) return p; switches++; if (j >= 0 && j !== i) { const w = waiters[j]; waiters[j] = null; if (w) w(0n); } else if (j === i) { const w = waiters[i]; waiters[i] = null; w(0n); } return p; }) } };
    const { instance } = await WA.instantiate(bytes('fib'), imp);
    const run = WA.promising(instance.exports.run);
    const ps = [];
    const t0 = hr();
    for (let i = 0; i < F; i++) ps.push(run(BigInt(i), N, depth).then((v) => { done[i] = true; live--; const j = next(i); if (j >= 0) { const w = waiters[j]; waiters[j] = null; if (w) w(0n); } return v; }));
    // all started and suspended at their first yield: wake fiber 0
    starting = false; { const w = waiters[0]; waiters[0] = null; w(0n); }
    await Promise.all(ps);
    return { ms: hr() - t0, switches };
  }
  // ---------- Asyncify fibers: unwind to the host, rewind the next ----------
  async function asyncify(F, N, depth) {
    let dv; const mod = await WA.instantiate(bytes('fibA'), { env: { yield: (id) => { if (ex.asyncify_get_state() === 2) { ex.asyncify_stop_rewind(); return 0n; } dv.setBigUint64(cur, BigInt(cur + 16), true); ex.asyncify_start_unwind(BigInt(cur)); pending = true; return 0n; } } });
    const ex = mod.instance.exports; dv = new DataView(ex.memory.buffer);
    let cur = 0, pending = false, switches = 0;
    const st = []; for (let i = 0; i < F; i++) { const a = 1024 + i * 32768; dv.setBigUint64(a, BigInt(a + 16), true); dv.setBigUint64(a + 8, BigInt(a + 32768), true); st.push({ a, state: 0, done: false }); }
    // memory is 16 pages = 1 MiB: F <= 250 for the Asyncify side
    const t0 = hr(); let live = F;
    while (live) {
      for (let i = 0; i < F; i++) {
        const f = st[i]; if (f.done) continue; cur = f.a;
        if (f.state === 1) ex.asyncify_start_rewind(BigInt(f.a));
        const r = ex.run(BigInt(i), N, depth);
        if (ex.asyncify_get_state() === 1) { ex.asyncify_stop_unwind(); f.state = 1; switches++; } else { f.done = true; live--; }
      }
    }
    return { ms: hr() - t0, switches };
  }
  R.switch = {}; R.base = {};
  for (const depth of [0, 16, 64, 256]) { const { instance } = await WA.instantiate(bytes('fib'), { env: { yield: (x) => 0n } }); const t = hr(); instance.exports.run(0n, 200000, depth); const t2 = hr(); instance.exports.run(0n, 200000, depth); R.base['depth' + depth + '_ns_per_yield_no_switch'] = +(Math.min(hr() - t2, t2 - t) * 1e6 / 200000).toFixed(0); }
  const N = opt.N || 20000;
  for (const depth of [0, 16, 64, 256]) {
    if (opt.log) console.log('depth', depth); const a = await jspi(2, N, depth), b = await jspi(2, N, depth); if (opt.log) console.log('jspi ok');
    const c = await asyncify(2, N, depth), d = await asyncify(2, N, depth);
    const j = Math.min(a.ms, b.ms), y = Math.min(c.ms, d.ms);
    R.switch['depth' + depth] = { jspi_ns_per_switch: +(j * 1e6 / a.switches).toFixed(0), asyncify_ns_per_switch: +(y * 1e6 / c.switches).toFixed(0) };
  }
  // ---------- many stacks ----------
  if (opt.log) console.log(JSON.stringify(R)); R.many = {};
  const rss = () => (typeof process !== 'undefined' ? process.memoryUsage().rss : (performance.memory ? performance.memory.usedJSHeapSize : 0));
  for (const F of opt.counts || [1000, 3000, 10000, 30000, 100000]) {
    try { const r0 = rss(); const t = hr(); const r = await jspi(F, 3, 8); R.many['F' + F] = { ok: true, ms: +(hr() - t).toFixed(0), switches: r.switches, rss_delta_MB: +((rss() - r0) / 1048576).toFixed(0) }; }
    catch (e) { R.many['F' + F] = { ok: false, err: String(e).slice(0, 120) }; }
  }
  // all F pending at once, measure memory while they are suspended
  if (opt.log) console.log(JSON.stringify(R)); R.pending = {};
  for (const F of opt.pend || [3000]) {
    try {
      const w = []; const imp = { env: { yield: new WA.Suspending(() => new Promise((r) => w.push(r))) } };
      const { instance } = await WA.instantiate(bytes('fib'), imp); const run = WA.promising(instance.exports.run);
      const r0 = rss(); const t = hr(); const ps = []; for (let i = 0; i < F; i++) ps.push(run(BigInt(i), 1, 32));
      const r1 = rss(); const ms = hr() - t; w.forEach((r) => r(0n)); await Promise.all(ps);
      R.pending['F' + F] = { ok: true, start_ms: +ms.toFixed(0), rss_MB_per_suspended_stack: +((r1 - r0) / F / 1048576 * 1024).toFixed(0) + ' KB' };
    } catch (e) { R.pending['F' + F] = { ok: false, err: String(e).slice(0, 160) }; }
  }
  // ---------- stack depth in a JSPI stack ----------
  if (opt.log) console.log(JSON.stringify(R)); R.depth = {};
  for (const depth of [1000, 5000, 10000, 20000, 50000, 100000]) {
    try { const imp = { env: { yield: new WA.Suspending(async (id) => 0n) } }; const { instance } = await WA.instantiate(bytes('fib'), imp); await WA.promising(instance.exports.run)(0n, 1, depth); R.depth['d' + depth] = 'ok'; }
    catch (e) { R.depth['d' + depth] = String(e).slice(0, 80); }
  }
  // ---------- traps and exceptions across a suspension ----------
  R.trap = {};
  { const imp = (rej) => ({ env: { yield: new WA.Suspending(async () => { await 0; if (rej) throw new Error('js-reject'); return 0n; }) } });
    for (const [name, mode, rej] of [['wasm trap after resume', 1, false], ['JS rejection into wasm', 0, true], ['normal', 0, false]]) {
      try { const { instance } = await WA.instantiate(bytes('trap'), imp(rej)); const other = WA.promising(instance.exports.run)(5n, 0); other.catch(() => {}); const v = await WA.promising(instance.exports.run)(1n, mode); R.trap[String(name)] = 'returned ' + v; await other.catch(() => {}); }
      catch (e) { R.trap[String(name)] = e.constructor.name + ': ' + String(e.message).slice(0, 60); }
    }
    // a second fiber still runs after the first trapped
    try { const { instance } = await WA.instantiate(bytes('trap'), imp(false)); const r = WA.promising(instance.exports.run); const a = r(1n, 1).catch((e) => 'trap:' + e.constructor.name); const b = r(2n, 0); R.trap.siblings = [await a, String(await b)]; } catch (e) { R.trap.siblings = String(e); }
  }
  return R;
}
if (typeof module !== 'undefined') module.exports = ssbench;
