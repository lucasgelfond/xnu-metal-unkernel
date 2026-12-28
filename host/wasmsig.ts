// Function signatures of a wasm module, by function index (imports first),
// parsed from the binary: Node 22 has no type reflection. The host uses it to
// call C function pointers whose type was cast away (XNU casts thread
// continuations of other shapes to thread_continue_t; wasm traps on a
// call_indirect type mismatch, arm64 does not care).
const VT = { 0x7f: 'i32', 0x7e: 'i64', 0x7d: 'f32', 0x7c: 'f64' };
export function funcSigs(buf) {
  let p = 8;
  const leb = () => { let r = 0, s = 0, b; do { b = buf[p++]; r += (b & 0x7f) * 2 ** s; s += 7; } while (b & 0x80); return r; };
  const types = [], funcs = [];
  while (p < buf.length) {
    const id = buf[p++]; const size = leb(); const start = p;
    if (id === 1) {
      const n = leb();
      for (let i = 0; i < n; i++) {
        p++; // 0x60
        const np = leb(); const params = []; for (let j = 0; j < np; j++) params.push(VT[buf[p++]] ?? '?');
        const nr = leb(); const results = []; for (let j = 0; j < nr; j++) results.push(VT[buf[p++]] ?? '?');
        types.push(`${params.join(',')}:${results.join(',')}`);
      }
    } else if (id === 2) {
      const n = leb();
      for (let i = 0; i < n; i++) {
        { const l1 = leb(); p += l1; const l2 = leb(); p += l2; } const kind = buf[p++];
        if (kind === 0) funcs.push(types[leb()]);
        else if (kind === 1) { p++; const f = leb(); leb(); if (f & 1) leb(); }
        else if (kind === 2) { const f = leb(); leb(); if (f & 1) leb(); }
        else if (kind === 3) p += 2;
        else if (kind === 4) { p++; leb(); }
      }
    } else if (id === 3) {
      const n = leb(); for (let i = 0; i < n; i++) funcs.push(types[leb()]);
      break;
    } else if (id > 3) {
      break;
    }
    p = start + size;
  }
  return funcs;
}
// Codes understood by port/osfmk-wasm/wasm_cswitch.c (xnu_wasm_call_cont).
export const SIG_CODES = { ':': 1, 'i64:': 2, 'i64,i32:': 3, ':i32': 4, 'i64:i32': 5, 'i64,i32:i32': 6, 'i32:': 7, 'i64,i64:': 8,
  'i64,i64,i64,i32:': 9, 'i64,i64,i64,i32:i32': 10, 'i64,i64:i32': 11, 'i64,i64,i64:': 12,
  // binaryen --fpcast-emu thunk (boot-iter.sh): any call works, the thunk adapts it
  [Array(16).fill('i64').join(',') + ':i64']: 99 };
export function funcSigCodes(buf) {
  const sigs = funcSigs(buf), out = new Uint8Array(sigs.length);
  for (let i = 0; i < sigs.length; i++) out[i] = SIG_CODES[sigs[i]] ?? 0;
  return out;
}
