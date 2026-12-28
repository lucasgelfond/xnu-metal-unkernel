// SPDX-License-Identifier: GPL-2.0-or-later
// A process of a running guest as a replayable trace, with a kwemu built with -Dkwemu-record (JIT off):
//   KW_TRACE=DIR node --import tools/kwemu-aot/trace.ts run.ts ...
// A console line "TRACE name" (echoed by the guest) arms it: every address space switched to after it (a pgd change, so the
// TLB is empty and every page used is filled, hence recorded) is traced, one file each, DIR/name.<n>.trace, until "TRACE off"
// (or KW_TRACE_MB, 150, each; KW_TRACE_TOTAL_MB, 8000, all). replay.ts runs a trace on any kwemu and checks every slice.
// Slice: entry registers, pages that changed since (contents, protection), counter, the budget used, exit registers, event.
// File: records of u32 type, u32 length, payload. 1: slice begin {regs 800, counter u64, tpidrro u64, switched u32, pad}
// 2: page {vpn u64, prot u32, host page u32 (host address / 4096 + 1: pages with the same one are one page, aliases), 4096 bytes}  3: prot {vpn u64, prot u32, pad}  4: slice end {regs 800, event u32 kind, access u32, addr u64, insn u64, insns u64}
// The contents are the guest's memory (Apple's code, the user's data): the files stay on this machine.
import fs from 'node:fs';
const DIR = process.env.KW_TRACE;
if (DIR) {
  const MB = Number(process.env.KW_TRACE_MB ?? 150) * 1e6, TOTAL = Number(process.env.KW_TRACE_TOTAL_MB ?? 8000) * 1e6;
  let total = 0; const SKIPX = process.env.KW_TRACE_SKIPX !== '0';
  let mem, u8, dv, name = null, n = 0; const procs = new Map();
  const view = () => { if (u8?.buffer !== mem.buffer) { u8 = new Uint8Array(mem.buffer); dv = new DataView(mem.buffer); } };
  const B = (a) => Number(dv.getBigUint64(a, true));
  const out = (p, type, ...bufs) => { let l = 0; for (const b of bufs) l += b.length; const h = Buffer.alloc(8); h.writeUInt32LE(type, 0); h.writeUInt32LE(l, 4); p.q.push(h, ...bufs); p.bytes += l + 8; total += l + 8; p.pend += l + 8; if (p.pend > 4e6) flush(p); };
  const flush = (p) => { fs.writeSync(p.fd, Buffer.concat(p.q)); p.q = []; p.pend = 0; };
  // effective protection (1 R, 2 W, 4 X) and host page of vpn, by the guest's tables
  function walk(base, pgd, vpn) {
    let t = pgd;
    for (let l = 3; l >= 0; l--) {
      const i = Math.floor(vpn / 2 ** (9 * l)) % 512, a = base + t + i * 8, lo = dv.getUint32(a, true), hi = dv.getUint32(a + 4, true);
      if (!(lo & 1)) return null;
      const pa = ((hi & 0x3fffff) * 2 ** 22 + (lo >>> 10)) * 4096;
      if (lo & 14) { if (l || !(lo & 0x10) || !(lo & 0x40)) return null; return [base + pa, ((lo & 2) ? 1 : 0) | ((lo & 4) && (lo & 0x80) ? 2 : 0) | ((lo & 8) ? 4 : 0)]; }
      t = pa;
    }
    return null;
  }
  let cur = null, lastPgd = -1, t0 = 0;
  function trace(kind, a, b, c) {
    view();
    if (kind === 2) {
      const cpu = Number(a), pgd = B(cpu + 8), switched = pgd !== lastPgd; lastPgd = pgd; cur = null;
      if (name && switched && !procs.has(pgd) && total < TOTAL) { const f = `${DIR}/${name}.${++n}.trace`; procs.set(pgd, { fd: fs.openSync(f, 'w'), f, q: [], pend: 0, bytes: 0, slices: 0, insns: 0, pages: new Map() }); }
      const p = procs.get(pgd); if (!p || p.full) return 0;
      if (p.bytes > MB || total > TOTAL) { p.full = true; flush(p); return 0; }
      const base = B(cpu), regs = Number(b); p.cpu = cpu; p.base = base; p.pgd = pgd;
      p.begin = Buffer.alloc(824); p.begin.set(u8.subarray(regs, regs + 800), 0); p.begin.writeUInt32LE(switched ? 1 : 0, 816); p.budget = B(cpu + 24); p.icount = B(cpu + 32);
      p.begin.writeBigUInt64LE(aux(cpu, 0), 800); p.begin.writeBigUInt64LE(aux(cpu, 1), 808);
      out(p, 1, p.begin);
      p.sn = (p.sn ?? 0) + 1;
      for (const [vpn, g] of p.pages) {
        const w = walk(base, pgd, vpn), prot = w ? w[1] : 0;
        if (w) g.ok = p.sn;
        // code that is not writable, still on the same host page: unchanged (skips most of the compares)
        if (SKIPX && w && w[0] === g.host && prot === g.prot && (prot & 6) === 4) continue;
        const moved = w && w[0] !== g.host; if (w) g.host = w[0];
        if (w && (moved || Buffer.compare(g.data, u8.subarray(w[0], w[0] + 4096)) !== 0)) { g.data.set(u8.subarray(w[0], w[0] + 4096)); page(p, vpn, prot, g.data, w[0]); g.prot = prot; } else if (prot !== g.prot) { const h = Buffer.alloc(16); h.writeBigUInt64LE(BigInt(vpn)); h.writeUInt32LE(prot, 8); out(p, 3, h); g.prot = prot; }
      }
      cur = p; return 1;
    }
    if (kind === 1) {
      const p = cur; if (!p) return 0; const vpn = Number(a), host = Number(b);
      const g = p.pages.get(vpn), now = u8.subarray(host, host + 4096);
      // a page seen before is recorded again if it changed meanwhile unseen (its accessed bit was clear at the slice's start,
      // so the walk skipped it; kwemu set the bit itself) or moved
      // (only a page the slice's start did not check: once checked, its changes in the slice are the slice's own writes)
      if (!g) { const w = walk(p.base, p.pgd, vpn), data = Buffer.from(now); p.pages.set(vpn, { data, prot: w ? w[1] : 0, host, ok: p.sn }); page(p, vpn, w ? w[1] : 0, data, host); }
      else if (g.ok !== p.sn) { g.ok = p.sn; if (g.host !== host || Buffer.compare(g.data, now) !== 0) { const w = walk(p.base, p.pgd, vpn); g.data.set(now); g.host = host; g.prot = w ? w[1] : g.prot; page(p, vpn, g.prot, g.data, host); } }
      return 0;
    }
    const p = cur; if (!p) return 0; const cpu = Number(a), regs = Number(b);
    const h = Buffer.alloc(832); h.set(u8.subarray(regs, regs + 800), 0); h.writeUInt32LE(Number(c), 800); h.writeUInt32LE(dv.getUint32(cpu + 44, true), 804); h.set(u8.subarray(cpu + 48, cpu + 64), 808); const ni = B(cpu + 32) - p.icount; h.writeBigUInt64LE(BigInt(ni), 824);
    out(p, 4, h); p.slices++; p.insns += ni;
    for (const [vpn, g] of p.pages) { if (!(g.prot & 2)) continue; const w = walk(p.base, p.pgd, vpn); if (w && Buffer.compare(g.data, u8.subarray(w[0], w[0] + 4096)) !== 0) g.data.set(u8.subarray(w[0], w[0] + 4096)); }
    cur = null; return 0;
  }
  const page = (p, vpn, prot, data, host) => { const h = Buffer.alloc(16); h.writeBigUInt64LE(BigInt(vpn)); h.writeUInt32LE(prot, 8); h.writeUInt32LE(Math.floor(host / 4096) + 1, 12); out(p, 2, h, Buffer.from(data)); };
  let auxAt = null; const aux = (cpu, i) => (auxAt ? dv.getBigUint64(auxAt[i], true) : 0n);
  const real: (...args: any[]) => Promise<any> = WebAssembly.instantiate as any;
  (WebAssembly as any).instantiate = async (m, imp, ...r) => {
    if (!imp?.unkernel) return real(m, imp, ...r);
    imp.unkernel.kw_host_record = (kind, a, b, c) => { if (kind === 4) auxAt = [Number(a), Number(b)]; };
    imp.unkernel.kw_host_trace = trace; mem = imp.env?.memory;
    const x = await real(m, imp, ...r); mem ??= (x.instance ?? x).exports.memory; return x;
  };
  const w = process.stdout.write.bind(process.stdout); let tail = '';
  process.stdout.write = (s, ...r) => { tail = (tail + (typeof s === 'string' ? s : Buffer.from(s).toString('latin1'))).slice(-4000); const m = tail.match(/\nTRACE (\w+)\r*\n/); if (m) { tail = tail.slice(m.index + m[0].length - 1); name = m[1] === 'off' ? null : m[1]; n = 0; if (!name) { for (const p of procs.values()) p.full = true; } } return w(s, ...r); };
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => process.exit(0));
  process.on('exit', () => { for (const p of procs.values()) { if (p.pend) flush(p); if (p.insns < 3e6) { fs.closeSync(p.fd); fs.unlinkSync(p.f); continue; } process.stderr.write(`[trace] ${p.f}: ${p.slices} slices, ${(p.insns / 1e6).toFixed(1)} M instructions, ${p.pages.size} pages, ${(p.bytes / 1e6).toFixed(1)} MB${p.bytes > MB ? ' (cut)' : ''}\n`); } });
}
