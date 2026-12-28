// Map a code offset from a V8 wasm stack trace (wasm-function[N]:0xOFF) to
// the function and the offset inside its body, for llvm-objdump of the
// object the function came from (wasm-ld keeps padded LEBs, so body offsets
// match the relocatable object's).
//   node tools/xnu-node/wasmloc.ts xnu.wasm 0x6e651a [more offsets...]
import fs from 'node:fs';
const buf = fs.readFileSync(process.argv[2]);
let p = 8;
const leb = () => { let r = 0n, s = 0n, b; do { b = buf[p++]; r |= BigInt(b & 0x7f) << s; s += 7n; } while (b & 0x80); return Number(r); };
let nimports = 0, codeStart = -1, codeEnd = -1, names = new Map();
while (p < buf.length) {
  const id = buf[p++]; const size = leb(); const start = p;
  if (id === 2) { // imports: count function imports
    let n = leb();
    for (let i = 0; i < n; i++) {
      { const l1 = leb(); p += l1; const l2 = leb(); p += l2; } const kind = buf[p++];
      if (kind === 0) { leb(); nimports++; } else if (kind === 1) { p++; const f = leb(); leb(); if (f & 1) leb(); }
      else if (kind === 2) { const f = leb(); leb(); if (f & 1) leb(); } else if (kind === 3) { p += 2; } else if (kind === 4) { p++; leb(); }
    }
  } else if (id === 10) { codeStart = start; codeEnd = start + size; }
  else if (id === 0) {
    const nl = leb(); const nm = buf.subarray(p, p + nl).toString(); p += nl;
    if (nm === 'name') {
      while (p < start + size) {
        const sub = buf[p++]; const ss = leb(); const se = p + ss;
        if (sub === 1) { const n = leb(); for (let i = 0; i < n; i++) { const idx = leb(); const l = leb(); names.set(idx, buf.subarray(p, p + l).toString()); p += l; } }
        p = se;
      }
    }
  }
  p = start + size;
}
p = codeStart; const nfun = leb(); const bodies = [];
for (let i = 0; i < nfun; i++) { const sz = leb(); bodies.push([p, p + sz]); p += sz; }
for (const a of process.argv.slice(3)) {
  const off = Number(a);
  const i = bodies.findIndex(([s, e]) => off >= s && off < e);
  if (i < 0) { console.log(a, 'not in code'); continue; }
  const idx = i + nimports;
  console.log(`${a}: function ${idx} ${names.get(idx) ?? '?'}, body offset 0x${(off - bodies[i][0]).toString(16)} (body 0x${bodies[i][0].toString(16)}-0x${bodies[i][1].toString(16)})`);
}
