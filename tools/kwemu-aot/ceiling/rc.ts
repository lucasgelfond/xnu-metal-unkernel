// SPDX-License-Identifier: GPL-2.0-or-later
// Replaying a trace (trace.mjs) on a kwemu harness, checked slice by slice: exit registers, event and instruction count.
// @ts-expect-error -- served at /merge.mjs in browser worker
import { mergeSpecs } from './merge.mjs';
// dyn: units asked for at run time (kw_host_aot_want, aot.note) instead of a spec: { threshold, delay (slices before a unit
// asked for is installed: the compile Worker's latency), queue (the host's onWant pushes {pc, bytes} into it) }. Their
// translation happens between slices, outside the time measured (a compile Worker's work).
export function replay(ex, mem, trace, { lax = false, ref = false, spec = null, flags = 20, idx = BigInt, max = Infinity, again = false, dyn = null } = {}) {
  const a = (n) => idx(n), num = Number, dv = new DataView(trace.buffer, trace.byteOffset, trace.byteLength);
  const regs = num(ex.kwh_rinit(ref ? 1 : 0)), ev = num(ex.kwh_rev()); let m = new Uint8Array(mem.buffer), v = new DataView(mem.buffer);
  const fresh = () => { if (m.buffer !== mem.buffer) { m = new Uint8Array(mem.buffer); v = new DataView(mem.buffer); } };
  const r: Record<string, any> = { slices: 0, insns: 0, ms: 0, bad: null, events: {}, pages: 0 };
  if (spec) { const ptr = num(ex.kwh_buf(a(1))); fresh(); m.set(spec, ptr + 4096); const t = performance.now(); r.module = num(ex.kwh_raot(a(4096), (flags | 1 << 30) >>> 0)); r.buildMs = performance.now() - t; fresh(); if (!r.module) throw new Error('aot'); r.st = Array.from(new BigUint64Array(mem.buffer, ptr, 8), num); }
  if (again) { ex.kwh_ragain(); fresh(); }
  if (dyn) { if (!num(ex.kwh_rarea(dyn.threshold))) throw new Error('aot area'); fresh(); r.installed = 0; r.translateMs = 0; }
  // the units asked for at least `delay` slices ago, as one module (dyn.batch, default) or one each
  const install = () => {
    const ready = [];
    while (dyn.queue.length && dyn.queue[0].slice + dyn.delay <= r.slices) ready.push(dyn.queue.shift().bytes);
    if (!ready.length) return;
    for (const bytes of dyn.batch === false ? ready : [mergeSpecs(ready)]) {
      const ptr = num(ex.kwh_buf(a(1))); fresh();
      new BigUint64Array(mem.buffer, ptr + (96 << 20), bytes.length).set(bytes);
      const t = performance.now(); if (num(ex.kwh_raot(a(96 << 20), (flags | 1 << 30) >>> 0))) r.installed++; r.translateMs += performance.now() - t; fresh();
    }
  };
  if (process.env.PREMAP) { let pp = 0; const seen = new Set(); while (pp + 8 <= trace.length) { const ty = dv.getUint32(pp, true), ln = dv.getUint32(pp + 4, true), qq = pp + 8; pp = qq + ln; if (ty === 2) { const vpn = dv.getBigUint64(qq, true); const lo = BigInt(process.env.DMLO ?? 0) >> 12n, ln = BigInt(process.env.DMLEN ?? 0) >> 12n; if (ln && !(vpn >= lo && vpn < lo + ln)) continue; if (seen.has(vpn)) continue; seen.add(vpn); const h = num(ex.kwh_rpage(vpn, 7)); fresh(); m.set(trace.subarray(qq + 16, qq + 4112), h); } } console.log('premapped', seen.size); }
  let p = 0, begin = -1, end = trace.length, half = null;
  const frames = new Map();
  while (p + 8 <= end) {
    const type = dv.getUint32(p, true), len = dv.getUint32(p + 4, true), q = p + 8; p = q + len;
    if (p > end) break; // a trace cut while it was written
    if (type === 1) begin = q;
    else if (type === 2) { // a page's contents; pages with the same host page id are one (aliases)
      const id = dv.getUint32(q + 12, true); let fr = 0n;
      if (id) { fr = frames.get(id); if (fr === undefined) { fr = BigInt(ex.kwh_ralloc()); frames.set(id, fr); } }
      const h = num(id ? ex.kwh_rmap(dv.getBigUint64(q, true), dv.getUint32(q + 8, true), fr) : ex.kwh_rpage(dv.getBigUint64(q, true), dv.getUint32(q + 8, true)));
      fresh(); m.set(trace.subarray(q + 16, q + 4112), h); r.pages++; }
    else if (type === 3) ex.kwh_rpage(dv.getBigUint64(q, true), dv.getUint32(q + 8, true));
    else {
      const kind = dv.getUint32(q + 800, true), n = num(dv.getBigUint64(q + 824, true));
      m.set(trace.subarray(begin, begin + 800), regs);
      const i0 = num(ex.kwh_ricount()), budget = lax || kind === 0 || kind === 6 ? n : n + 100000;
      if (dyn) {
        if (dyn.period && r.slices - (r.lastSnap ?? -1e9) >= dyn.period && num(ex.kwh_rready()) >= (dyn.min ?? 1)) { // a snapshot (a CPU's host, now and then)
          const t = performance.now(), n = num(ex.kwh_rsnapshot()); fresh();
          if (n) { dyn.queue.push({ bytes: new BigUint64Array(mem.buffer, num(ex.kwh_rsnapat()), n).slice(), slice: r.slices }); r.snaps = (r.snaps ?? 0) + 1; }
          r.snapMs = (r.snapMs ?? 0) + performance.now() - t; r.lastSnap = r.slices;
        }
        for (const q of dyn.queue) q.slice ??= r.slices; install();
      }
      if (budget && !process.env.SKIPRUN) {
        const sw = dv.getUint32(begin + 816, true);
        const t = performance.now(), k = ex.kwh_rrun(BigInt(budget), dv.getBigUint64(begin + 800, true), dv.getBigUint64(begin + 808, true), sw);
        r.ms += performance.now() - t;
        fresh(); const got = num(ex.kwh_ricount()) - i0; let why = null;
        if (k !== (kind === 6 ? 0 : kind)) why = `event ${k} for ${kind}`; else if (got !== n) why = `${got} instructions for ${n}`;
        else if (k !== 0 && (k === 1 ? false : v.getBigUint64(ev + 8, true) !== dv.getBigUint64(q + 808, true))) why = 'event address';
        else for (let i = 0; i < 800; i += 8) if (v.getBigUint64(regs + i, true) !== dv.getBigUint64(q + i, true)) { why = `register at ${i}: ${v.getBigUint64(regs + i, true).toString(16)} for ${dv.getBigUint64(q + i, true).toString(16)}`; break; }
        if (process.env.DBG && r.slices < (+process.env.DBG)) console.log('slice', r.slices, 'kind', kind, 'k', k, 'got', got, 'n', n, 'pc', v.getBigUint64(regs + 256, true).toString(16), why ?? '');
        if (lax) { r.got = (r.got ?? 0) + got; if (got !== n && r.firstDiv === undefined) r.firstDiv = r.slices; r.nbad = (r.nbad ?? 0) + (why ? 1 : 0); why = null; }
        if (why) { r.bad = `slice ${r.slices}: ${why} (pc ${v.getBigUint64(regs + 256, true).toString(16)}, from ${dv.getBigUint64(begin + 256, true).toString(16)})`; break; }
      }
      r.events[kind] = (r.events[kind] ?? 0) + 1; r.slices++; r.insns += n;
      if (half === null && p > end / 2) half = { ms: r.ms, insns: r.insns };
      if (r.slices >= max) break;
    }
  }
  r.half = half ?? { ms: 0, insns: 0 }; const c = num(ex.kwh_rcounters()); if (c && (spec || again)) r.counters = Array.from(new BigUint64Array(mem.buffer, c, 13), num).slice(7);
  return r;
}
