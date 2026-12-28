// Give the kernel module arm64's integer division semantics.
//   node tools/xnu-link/arm64_div.ts IN.wasm OUT.wasm
//
// arm64's UDIV/SDIV never trap: x / 0 = 0, INT_MIN / -1 = INT_MIN, and the
// remainder compilers build from them (x - (x / y) * y) is x for y = 0. XNU
// relies on that without knowing it (sched_clutch divides by intervals that
// can be 0); wasm's div/rem trap instead. This rewrites every i32/i64
// div_s/div_u/rem_s/rem_u in the code section into a call to a helper with
// the arm64 result, appended as new functions (no existing index moves).
// Handles what LLVM's wasm64 output uses: MVP, sign-ext, bulk memory,
// non-trapping float-to-int, memory64, reference types, atomics; not SIMD/EH.
import fs from 'node:fs';

const [inp, out] = process.argv.slice(2);
const buf = fs.readFileSync(inp);
let p = 0;
const u = () => { let r = 0, s = 0, b; do { b = buf[p++]; r += (b & 0x7f) * 2 ** s; s += 7; } while (b & 0x80); return r; };
const skipLeb = () => { while (buf[p++] & 0x80); };
const lebU = (n) => { const o = []; do { let b = n % 128; n = Math.floor(n / 128); if (n) b |= 0x80; o.push(b); } while (n); return o; };

if (buf.readUInt32LE(0) !== 0x6d736100) throw new Error('not wasm');
p = 8;
const sections = [];
while (p < buf.length) {
  const id = buf[p++]; const size = u(); sections.push({ id, start: p, size }); p += size;
}
const sec = (id) => sections.find((s) => s.id === id);

// counts: imported functions, types, defined functions
let nImportFuncs = 0;
{ const s = sec(2); if (s) { p = s.start; const n = u(); for (let i = 0; i < n; i++) { const l1 = u(); p += l1; const l2 = u(); p += l2; const k = buf[p++];
  if (k === 0) { u(); nImportFuncs++; } else if (k === 1) { p++; const f = u(); u(); if (f & 1) u(); } else if (k === 2) { const f = u(); u(); if (f & 1) u(); } else if (k === 3) p += 2; else if (k === 4) { p++; u(); } } } }
p = sec(1).start; const nTypes = u();
p = sec(3).start; const nFuncs = u();

// helpers: [opcode, type (0: i32, 1: i64), body]
const I32 = 0x7f, I64 = 0x7e;
const helper = (t, op) => {
  const eqz = t === I32 ? 0x45 : 0x50, cst = t === I32 ? 0x41 : 0x42, eq = t === I32 ? 0x46 : 0x51;
  const min = t === I32 ? [0x80, 0x80, 0x80, 0x80, 0x78] : [0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x7f];
  const isDiv = op === 0x6d || op === 0x6e || op === 0x7f || op === 0x80, isSigned = op === 0x6d || op === 0x7f;
  const b = [0x20, 1, eqz, 0x04, t];                       // if (b == 0)
  b.push(...(isDiv ? [cst, 0] : [0x20, 0]));                //   div: 0, rem: a
  b.push(0x05);                                            // else
  if (isDiv && isSigned) {                                 //   a == MIN && b == -1 ? MIN : a / b
    b.push(0x20, 0, cst, ...min, eq, 0x20, 1, cst, 0x7f, eq, 0x71, 0x04, t, 0x20, 0, 0x05, 0x20, 0, 0x20, 1, op, 0x0b);
  } else {
    b.push(0x20, 0, 0x20, 1, op);                          //   wasm's own (rem_s MIN % -1 = 0 does not trap)
  }
  b.push(0x0b, 0x0b);
  return [0, ...b];                                        // no locals
};
const OPS = [0x6d, 0x6e, 0x6f, 0x70, 0x7f, 0x80, 0x81, 0x82];
const fnIndex = {}; OPS.forEach((op, i) => { fnIndex[op] = nImportFuncs + nFuncs + i; });

// rewrite the code section
const code = sec(10); p = code.start; const nBodies = u();
const outBodies = [];
let replaced = 0;
const bt = () => { const b = buf[p]; if (b === 0x40 || (b >= 0x6f && b <= 0x7f)) p++; else { let r = 0n, s = 0n, x; do { x = buf[p++]; r |= BigInt(x & 0x7f) << s; s += 7n; } while (x & 0x80); } };
const memarg = () => { const a = u(); if (a & 0x40) u(); skipLeb(); };
for (let f = 0; f < nBodies; f++) {
  const size = u(); const bodyStart = p, bodyEnd = p + size;
  const nl = u(); for (let i = 0; i < nl; i++) { u(); p++; }
  const pieces = []; let last = bodyStart;
  while (p < bodyEnd) {
    const at = p, op = buf[p++];
    if (fnIndex[op] !== undefined && op >= 0x6d) {
      if (process.env.DIV_DEBUG && f === +process.env.DIV_DEBUG) console.log(`f${f} @${at} op 0x${op.toString(16)} ctx ${buf.subarray(at - 12, at + 1).toString("hex")}`);
      pieces.push(buf.subarray(last, at), Buffer.from([0x10, ...lebU(fnIndex[op])])); last = p; replaced++; continue;
    }
    switch (op) {
      case 0x02: case 0x03: case 0x04: bt(); break;
      case 0x0c: case 0x0d: case 0x10: case 0x12: u(); break;
      case 0x0e: { const n = u(); for (let i = 0; i <= n; i++) u(); break; }
      case 0x11: case 0x13: u(); u(); break;
      case 0x1c: { const n = u(); p += n; break; }
      case 0x20: case 0x21: case 0x22: case 0x23: case 0x24: case 0x25: case 0x26: u(); break;
      case 0x3f: case 0x40: u(); break;
      case 0x41: case 0x42: skipLeb(); break;
      case 0x43: p += 4; break;
      case 0x44: p += 8; break;
      case 0xd0: p++; break;
      case 0xd2: u(); break;
      case 0xfc: { const sub = u();
        if (sub === 8 || sub === 10 || sub === 12 || sub === 14) { u(); u(); } else if (sub === 9 || sub === 11 || sub === 13 || sub >= 15) u(); break; }
      case 0xfe: { const sub = u(); if (sub === 3) p++; else memarg(); break; }   // atomics (a kernel for several CPUs): the fence, else a memarg
      case 0xfd: case 0x06: case 0x07: case 0x08: case 0x09: case 0x18: case 0x19:
        throw new Error(`function ${f}: unsupported opcode 0x${op.toString(16)} at ${at}`);
      default:
        if (op >= 0x28 && op <= 0x3e) memarg();
        else if (!(op <= 0x01 || op === 0x05 || op === 0x0b || op === 0x0f || op === 0x1a || op === 0x1b || (op >= 0x45 && op <= 0xc4) || op === 0xd1))
          throw new Error(`function ${f}: unknown opcode 0x${op.toString(16)} at ${at} (body ${bodyStart})`);
    }
  }
  pieces.push(buf.subarray(last, bodyEnd));
  const body = Buffer.concat(pieces);
  outBodies.push(Buffer.from(lebU(body.length)), body);
}
const helpers = OPS.map((op) => Buffer.from(helper(op <= 0x70 ? I32 : I64, op)));
for (const h of helpers) outBodies.push(Buffer.from(lebU(h.length)), h);
const newCode = Buffer.concat([Buffer.from(lebU(nBodies + OPS.length)), ...outBodies]);

// new types (i32,i32)->i32 and (i64,i64)->i64, at the end of the type section
const typeSec = sec(1);
const newTypes = Buffer.concat([Buffer.from(lebU(nTypes + 2)), buf.subarray((() => { p = typeSec.start; u(); return p; })(), typeSec.start + typeSec.size),
  Buffer.from([0x60, 2, I32, I32, 1, I32, 0x60, 2, I64, I64, 1, I64])]);
const funcSec = sec(3);
const newFuncs = Buffer.concat([Buffer.from(lebU(nFuncs + OPS.length)), buf.subarray((() => { p = funcSec.start; u(); return p; })(), funcSec.start + funcSec.size),
  Buffer.from(OPS.flatMap((op) => lebU(op <= 0x70 ? nTypes : nTypes + 1)))]);

const parts = [buf.subarray(0, 8)];
for (const s of sections) {
  const content = s.id === 1 ? newTypes : s.id === 3 ? newFuncs : s.id === 10 ? newCode : buf.subarray(s.start, s.start + s.size);
  parts.push(Buffer.from([s.id, ...lebU(content.length)]), content);
}
fs.writeFileSync(out, Buffer.concat(parts));
console.log(`arm64_div: ${replaced} integer div/rem -> arm64 semantics (${OPS.length} helpers)`);
