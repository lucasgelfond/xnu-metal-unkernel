// usage: node bench.mjs module.wasm [reps]  -- microbenchmarks of non-switching kernel functions (no boot)
import fs from 'node:fs'; import { execFileSync } from 'node:child_process';
const file = process.argv[2], reps = +(process.argv[3] || 5);
const txt = execFileSync('wasm-objdump', ['-x', file], { maxBuffer: 1 << 30 }).toString();
const types = {}; for (const m of txt.matchAll(/^ - type\[(\d+)\] \(.*?\) -> (\w+)/gm)) types[m[1]] = m[2];
const imports = {}; for (const m of txt.matchAll(/^ - func\[\d+\] sig=(\d+) <[^>]*> <- (\w+)\.(\w+)/gm)) { (imports[m[2]] ??= {})[m[3]] = () => (types[m[1]] === 'i64' ? 0n : types[m[1]] === 'nil' ? undefined : 0); }
const t0 = performance.now();
const mod = await WebAssembly.compile(fs.readFileSync(file)); const tc = performance.now() - t0;
const t1 = performance.now(); const inst = await WebAssembly.instantiate(mod, imports); const ti = performance.now() - t1;
const ex: any = inst.exports, mem: any = ex.memory ?? Object.values(ex).find((x) => x instanceof WebAssembly.Memory);
const base = BigInt(mem.buffer.byteLength); mem.grow(512n); // 32 MB scratch
const u8 = () => new Uint8Array(mem.buffer), dv = () => new DataView(mem.buffer);
const P = (o) => base + BigInt(o);
const BUF = P(0), OUT = P(1 << 20), SRC = P(2 << 20), DST = P(10 << 20), WORK = P(20 << 20), FMT = P(30 << 20), VA = P(30 << 20) + 256n;
let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) >>> 0);
for (let i = 0; i < (8 << 20); i += 4) dv().setUint32(Number(SRC - base) + i + Number(base) - Number(base), 0, true);
const view = new DataView(mem.buffer);
const w32 = (a, v) => view.setUint32(Number(a), v, true), w64 = (a, v) => view.setBigUint64(Number(a), BigInt(v), true);
for (let i = 0; i < (1 << 20); i += 4) w32(SRC + BigInt(i), rnd() & 0x00ff00ff); // compressible-ish
const fmt = 'id %s n=%d x=%llx %5.5s\n'; u8().set(new TextEncoder().encode(fmt + '\0'), Number(FMT));
const sarg = FMT + 128n; u8().set(new TextEncoder().encode('hello-wasm\0'), Number(sarg));
w64(VA, sarg); w64(VA + 8n, 123456); w64(VA + 16n, 0xdeadbeefcafen); w64(VA + 24n, sarg);
const di = ex.ccsha256_di();
const tests = {
  sha256_1M: () => ex.ccdigest(di, 1n << 20n, SRC, OUT),
  crc32_1M: () => ex.crc32(0, SRC, 1n << 20n),
  snprintf_x1000: () => { let r = 0; for (let i = 0; i < 1000; i++) r += ex.snprintf(BUF, 128n, FMT, VA); return r; },
  lz4_enc_256K: () => ex.lz4raw_encode_buffer(DST, 400000n, SRC, 262144n, WORK),
  qsort_u32_x4096: () => { for (let i = 0; i < 4096; i++) w32(SRC + 4n * BigInt(i), rnd()); return ex.qsort(SRC, 4096n, 4n, 177n); },
};
const res: Record<string, any> = {}; const out: Record<string, any> = {}; const med: Record<string, any> = {};
for (const [n, f] of Object.entries(tests)) {
  let best = 1e18, r; try { for (let k = 0; k < 40; k++) f(); const ts = []; for (let k = 0; k < reps; k++) { const a = performance.now(); r = f(); ts.push(performance.now() - a); } ts.sort((x, y) => x - y); best = ts[0]; out[n] = best; med[n] = ts[ts.length >> 1]; res[n] = String(r); } catch (e) { out[n] = 'ERR ' + e.message; }
}
const chk = Buffer.from(mem.buffer, Number(DST), 4096).reduce((a, b) => (a * 31 + b) >>> 0, 7);
console.log(JSON.stringify({ file: file.split('/').slice(-2).join('/'), compile_ms: +tc.toFixed(0), inst_ms: +ti.toFixed(1), best_ms: Object.fromEntries(Object.entries(out).map(([k, v]) => [k, typeof v === 'number' ? +v.toFixed(3) : v])), med_ms: Object.fromEntries(Object.entries(med).map(([k, v]) => [k, +v.toFixed(3)])), ret: res, chk }));
