// SPDX-License-Identifier: GPL-2.0-or-later
// node --import tools/kwemu-aot/aotboot.ts run.ts ... with a kwemu built with -Dkwemu-aot (an experiment: the guest boots
// with -disable_aslr). KW_AOT=SPEC (mkspec.ts), KW_AOT_FLAGS. Translates in the guest's own kwemu at the first shared-cache code.
import fs from 'node:fs';
if (process.env.KW_AOT !== undefined) {
  const spec = process.env.KW_AOT ? fs.readFileSync(process.env.KW_AOT) : null, flags = (Number(process.env.KW_AOT_FLAGS ?? 4) | 1 << 30) >>> 0;
  const real: (...args: any[]) => Promise<any> = WebAssembly.instantiate as any; let ex, mem, aot, cpu0;
  const big = () => typeof ex.__indirect_function_table.length === 'bigint', idx = (n) => (big() ? BigInt(n) : Number(n));
  (WebAssembly as any).instantiate = async (m, imp, ...r) => {
    if (!imp?.unkernel) return real(m, imp, ...r);
    mem = imp.env.memory;
    Object.assign(imp.unkernel, {
      kw_host_aot_base: () => Number(aot.length),
      kw_host_aot(ptr, len, slots, enter) {
        const bytes = new Uint8Array(mem.buffer, Number(ptr), Number(len)).slice(); if (process.env.KW_AOT_DUMP) fs.writeFileSync(process.env.KW_AOT_DUMP, bytes);
        try {
          aot.grow(idx(slots)); const t = performance.now(), mod = new WebAssembly.Module(bytes), t1 = performance.now();
          const i = new WebAssembly.Instance(mod, { env: { memory: mem, table: ex.__indirect_function_table, aot, base: new WebAssembly.Global({ value: 'i64' }, 0n) } });
          ex.__indirect_function_table.set(idx(enter), i.exports.f);
          console.error(`[aot] module of ${bytes.length} bytes: compile ${(t1 - t).toFixed(1)} ms, instance ${(performance.now() - t1).toFixed(1)} ms`); return 0;
        } catch (e) { console.error('[aot] ' + e.message); return -1; }
      },
      kw_host_aot_ready(cpu) {
        if (!spec) return; cpu0 = cpu;
        const MB = 1 << 20, work = 256 * MB, out = 256 * MB, total = work + out + spec.length + 65536;
        const old = mem.grow(typeof mem.grow(idx(0)) === 'bigint' ? BigInt(Math.ceil(total / 65536)) : Math.ceil(total / 65536));
        const at = Number(old) * 65536, u = new Uint8Array(mem.buffer); u.set(spec, at);
        const w = (at + spec.length + 65535) & ~65535 || Math.ceil((at + spec.length) / 65536) * 65536, W = Math.ceil((at + spec.length) / 65536) * 65536, st = W; const a = (n) => (typeof cpu === 'bigint' ? BigInt(n) : Number(n));
        const t = performance.now(), n = ex.kw_aot_build(cpu, a(at), flags, 0n, a(W + 4096), a(work), a(W + 4096 + work), a(out - 8192), a(st));
        const s = new BigUint64Array(mem.buffer, st, 8); console.error(`[aot] build ${n} bytes in ${(performance.now() - t).toFixed(0)} ms: insns ${s[0]}, code ${s[1]}, skipped ${s[2]}, irreducible ${s[3]}, bugs ${s[4]}, functions ${s[5]}`);
      },
    });
    const x = await real(m, imp, ...r); ex = (x.instance ?? x).exports;
    aot = big() ? new WebAssembly.Table({ element: 'anyfunc', initial: 1n, address: 'i64' } as any) : new WebAssembly.Table({ element: 'anyfunc', initial: 1 });
    return x;
  };
  for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => process.exit(0));
  process.on('exit', () => { if (!cpu0) return; const c = new BigUint64Array(mem.buffer, Number(ex.kw_aot_counters(cpu0)), 11); console.error(`[aot] enters ${c[4]} handbacks ${c[5]} fills ${c[6]} finds ${c[7]} validates ${c[8]} insns ${c[9]}`); });
}
