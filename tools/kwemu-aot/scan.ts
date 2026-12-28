// SPDX-License-Identifier: GPL-2.0-or-later
// scan.ts HARNESS.wasm DIR [n]: translate every function of each text in DIR/*.txt.json + .bin (scan.py wrote them) and
// print the instruction classes. One line per file and the totals.
import fs from 'node:fs';
const [hp, dir] = process.argv.slice(2);
const u = new URL('../../work/kwemu-aot/test/kwemu-jit-host.mjs', import.meta.url).href;
const { createJitHost } = await import(u);
const names = ['family', 'inl', 'light', 'truth', 'branch', 'call', 'call_far', 'call_ind', 'ret', 'tail', 'switch', 'br_far', 'svc', 'brk', 'other', 'irreducible', 'f_all', 'f_whole', 'f_no_exit', 'f_big', 'f_irr', 'f_other', 'br_plain', 'failed'];
const tot = { insns: 0, bytes: 0, skipped: 0, ms: 0, funcs: 0, bugs: 0 }; for (const n of names) tot[n] = 0; const bad = new Map();
const sample = process.env.OUT ? [] : null;
let ex, mem, cur;
async function inst() { const jit = createJitHost({ mem32: !!process.env.MEM32 }); jit.imports.kw_host_aot = (p, l) => { if (process.env.DUMP) fs.writeFileSync(process.env.DUMP + '/' + cur + '.wasm', new Uint8Array(mem.buffer, Number(p), Number(l))); return 0; }; jit.imports.kw_host_aot_base = () => 1; const i = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(hp)), { unkernel: jit.imports, env: { host_write: (f, p, l) => process.stderr.write(Buffer.from(new Uint8Array(mem.buffer, Number(p), Number(l)))), host_now_ns: () => Number(process.hrtime.bigint()) } }); ex = i.exports; mem = ex.memory; jit.attach(ex); }
await inst();
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.spec')).sort()) {
  cur = f; const b = fs.readFileSync(dir + '/' + f), at = 4096; const ptr = Number(ex.kwh_buf(1n));
  if (b.length > 190 << 20) { console.log(f, 'too large'); continue; }
  new Uint8Array(mem.buffer, ptr + at, b.length).set(b);
  const t = performance.now(), n = Number(ex.kwh_aot_scan(BigInt(at), (Number(process.env.AOT ?? 4) | 1 << 30 | 1 << 29) >>> 0)), ms = performance.now() - t;
  if (!n) { console.log(f, 'FAILED (memory)'); await inst(); continue; }
  const s = Array.from(new BigUint64Array(mem.buffer, ptr, 48), Number);
  const r = { f, module: n, ms: Math.round(ms), insns: s[0], bytes: s[1], skipped: s[2], bugs: s[4], funcs: s[5] }; names.forEach((x, i) => { r[x] = s[16 + i]; tot[x] += s[16 + i]; });
  for (const k of ['insns', 'bytes', 'skipped', 'funcs', 'bugs']) tot[k] += r[k]; tot.ms += ms;
  for (const w of s.slice(40, 48)) if (w) bad.set(w, (bad.get(w) ?? 0) + 1);
  if (process.env.V) console.log(JSON.stringify(r), 'notgood', s[14], 'classes', s[15], 'ok', s[38], 'last', s[39].toString(16));
}
console.log(JSON.stringify(tot)); console.log('refused words (samples):', [...bad.keys()].slice(0, 40).map((x) => x.toString(16)).join(' '));
