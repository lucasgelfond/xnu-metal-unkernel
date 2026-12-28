// A kernel module that counts its page moves (docs/smp-plan-2.md, measurement M), without a build: counters are put into
// functions of the finished xnu.wasm, in the free part of kwemu's area. host/kernel.ts prints them with XNU_SMP_M=1.
//   node tools/xnu-perf/move-counters.ts xnu.wasm out.wasm
// (found by the functions' names; a kernel whose pv_retarget() has another shape is refused). Not for anything but counting.
import fs from 'node:fs';
import { sections, readLeb, leb } from '../xnu-link/shared_memory.ts';

// slot of each (host/kernel.ts XNU_SMP_M names them)
export const COUNTED = ['pmap_remove_options', 'pmap_enter_options_addr', 'kernel_unmap_page', 'pv_retarget', 'pmap_protect_options',
  'pmap_page_protect_options', 'pmap_clear_refmod_options'];
const MOVES_WITH_USER = 10, USER_MAPPINGS = 11, BEFORE_END = 16384;   // of the 1 MiB emu area

const [, , inp, outp] = process.argv, b = fs.readFileSync(inp), secs = sections(b), td = new TextDecoder();
const sleb = (n) => { n = BigInt(n); const o = []; for (;;) { const x = Number(n & 127n); n >>= 7n; if (n === 0n && !(x & 64)) { o.push(x); return o; } o.push(x | 128); } };
const str = (s, p) => { const [n, q] = readLeb(s, p); return [td.decode(s.subarray(q, q + Number(n))), q + Number(n)]; };
// function names -> index
const names = new Map();
for (const s of secs.filter((x) => x.id === 0)) {
  let [nm, p] = str(s.body, 0);
  if (nm !== 'name') continue;
  while (p < s.body.length) {
    const id = s.body[p], [n, q] = readLeb(s.body, p + 1);
    if (id === 1) { let [c, r] = readLeb(s.body, q); for (; c > 0n; c--) { let i, f; [i, r] = readLeb(s.body, r); [f, r] = str(s.body, r); if (COUNTED.includes(f)) names.set(f, Number(i)); } }
    p = q + Number(n);
  }
}
// the area: the export's global
const ex = new Map(); { const s = secs.find((x) => x.id === 7).body; let [c, p] = readLeb(s, 0); for (; c > 0n; c--) { let nm, i; [nm, p] = str(s, p); const k = s[p++]; [i, p] = readLeb(s, p); if (k === 3) ex.set(nm, Number(i)); } }
const area = (() => { const s = secs.find((x) => x.id === 6).body; let [c, p] = readLeb(s, 0); for (let g = 0; g < Number(c); g++) { p += 2; p++; let v = 0n, sh = 0n, x; do { x = s[p++]; v |= BigInt(x & 127) << sh; sh += 7n; } while (x & 128); if (s[p++] !== 0x0b) throw new Error('global'); if (g === ex.get('xnu_wasm_emu_area')) return v; } throw new Error('no xnu_wasm_emu_area'); })();
const at = area + (1n << 20n) - BigInt(BEFORE_END);
const inc = (slot) => { const a = [0x42, ...sleb(at + BigInt(slot * 8))]; return Buffer.from([...a, ...a, 0x29, 3, 0, 0x42, 1, 0x7c, 0x37, 3, 0]); };
const missing = COUNTED.filter((f) => !names.has(f));
if (missing.length) throw new Error(`functions not found: ${missing.join(', ')}`);
const slotOf = new Map(COUNTED.map((f, k) => [names.get(f), k]));
const nimp = (() => { const s = secs.find((x) => x.id === 2).body; let [c, p] = readLeb(s, 0), n = 0; for (; c > 0n; c--) { [, p] = str(s, p); [, p] = str(s, p); if (s[p++] !== 0) throw new Error('an import that is not a function'); [, p] = readLeb(s, p); n++; } return n; })();
const code = secs.find((x) => x.id === 10);
let [n, p] = readLeb(code.body, 0);
const out = [Buffer.from(leb(n))];
for (let i = 0; i < Number(n); i++) {
  const [size, q] = readLeb(code.body, p);
  let body = code.body.subarray(q, q + Number(size));
  p = q + Number(size);
  const k = slotOf.get(i + nimp);
  if (k !== undefined) {
    let [ng, e] = readLeb(body, 0);
    for (; ng > 0n; ng--) { [, e] = readLeb(body, e); e++; }
    let rest = Buffer.from(body.subarray(e));
    if (COUNTED[k] === 'pv_retarget') {       // if (pv != NULL) loop over the pv list
      const x = rest.indexOf(Buffer.from([0x42, 0, 0x52, 0x04, 0x40, 0x03, 0x40]));
      if (x < 0) throw new Error('pv_retarget() has another shape');
      rest = Buffer.concat([rest.subarray(0, x + 5), inc(MOVES_WITH_USER), rest.subarray(x + 5, x + 7), inc(USER_MAPPINGS), rest.subarray(x + 7)]);
    }
    body = Buffer.concat([body.subarray(0, e), inc(k), rest]);
  }
  out.push(Buffer.from(leb(body.length)), body);
}
code.body = Buffer.concat(out);
fs.writeFileSync(outp, Buffer.concat([b.subarray(0, 8), ...secs.flatMap((s) => [Buffer.from([s.id]), Buffer.from(leb(s.body.length)), s.body])]));
console.log(`${outp}: counters at 0x${at.toString(16)}`);
