// The one-CPU host does not change: without `smp` host/kernel.ts makes no Smp object, no SharedArrayBuffer, and passes
// views of the kernel's memory as they are (no copies); with a shared memory it copies. node --test tests/smp/host-off.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { createKernel } from '../../host/kernel.ts';
import { makeSysregs } from '../../host/sysregs.ts';

const leb = (n) => { const o = []; n = BigInt(n); do { const x = Number(n & 127n); n >>= 7n; o.push(n ? x | 128 : x); } while (n); return o; };
const str = (s) => { const u = new TextEncoder().encode(s); return [...leb(u.length), ...u]; };
const sec = (id, b) => [id, ...leb(b.length), ...b];
// a module with the two imports whose calls matter, a memory64 and exports w(ptr, len) and r(ptr, len)
const kernel = (shared) => Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
  ...sec(1, [1, 0x60, 2, 0x7e, 0x7e, 0]),
  ...sec(2, [2, ...str('xnu_host'), ...str('console_write'), 0, 0, ...str('xnu_host'), ...str('random_bytes'), 0, 0]),
  ...sec(3, [2, 0, 0]),
  ...sec(5, [1, shared ? 7 : 5, 1, 4]),
  ...sec(7, [3, ...str('memory'), 2, 0, ...str('w'), 0, 2, ...str('r'), 0, 3]),
  ...sec(10, [2, 8, 0, 0x20, 0, 0x20, 1, 0x10, 0, 0x0b, 8, 0, 0x20, 0, 0x20, 1, 0x10, 1, 0x0b])]);

async function make(shared) {
  let out = '';
  const k = await createKernel({ kernel: kernel(shared), env: {}, print: (s) => { out += s; } });
  return { k, out: () => out };
}

test('without smp: no Smp object, no SharedArrayBuffer, views are not copied', async () => {
  const SAB = globalThis.SharedArrayBuffer, dec = TextDecoder.prototype.decode, slice = Uint8Array.prototype.slice;
  const seen = [];
  let slices = 0;
  class NoSab { constructor() { throw new Error('a SharedArrayBuffer was made'); } }
  Object.defineProperty(NoSab, Symbol.hasInstance, { value: (x) => x instanceof SAB });
  globalThis.SharedArrayBuffer = NoSab as any;
  TextDecoder.prototype.decode = function (u) { seen.push(u); return dec.call(this, u); };
  Uint8Array.prototype.slice = function (...a) { slices++; return slice.apply(this, a); };
  try {
    const { k, out } = await make(false);
    assert.equal(k.smp, null);
    new Uint8Array(k.memory.buffer).set(new TextEncoder().encode('hello'), 64);
    seen.length = 0; slices = 0;
    k.exports.w(64n, 5n);
    assert.match(out(), /hello$/);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].buffer, k.memory.buffer);      // the view itself
    assert.equal(seen[0].byteOffset, 64);
    k.exports.r(128n, 16n);
    assert.equal(slices, 0);
    assert.ok(new Uint8Array(k.memory.buffer, 128, 16).some((x) => x));
  } finally { globalThis.SharedArrayBuffer = SAB; TextDecoder.prototype.decode = dec; Uint8Array.prototype.slice = slice; }
});

test('a shared memory (no smp): the decoder gets a copy that is not shared', async () => {
  const dec = TextDecoder.prototype.decode, seen = [];
  TextDecoder.prototype.decode = function (u) { seen.push(u); return dec.call(this, u); };
  try {
    const { k, out } = await make(true);
    assert.equal(k.smp, null);
    new Uint8Array(k.memory.buffer).set(new TextEncoder().encode('shared'), 64);
    seen.length = 0;
    k.exports.w(64n, 6n);
    assert.match(out(), /shared$/);
    assert.ok(seen[0].buffer instanceof ArrayBuffer);
  } finally { TextDecoder.prototype.decode = dec; }
});

test('sysregs without the options: MPIDR of CPU 0, the IRQ line and the timer as before', () => {
  const sr = makeSysregs({ now24MHz: () => 1000 } as any);
  assert.equal(sr.read('MPIDR_EL1'), 0x80000000n);
  sr.write('DAIF', 0n);
  assert.equal(sr.pending(), 0);
  sr.setIrq(1); assert.equal(sr.pending(), 1); assert.equal(sr.read('ISR_EL1'), 128n);
  sr.setIrq(0); assert.equal(sr.pending(), 0);
  sr.write('CNTV_CVAL_EL0', 1000n); assert.equal(sr.pending(), 2);
  sr.write('CNTV_CTL_EL0', 3n); assert.equal(sr.pending(), 0);
  sr.write('CNTV_CTL_EL0', 1n); sr.write('CNTV_CVAL_EL0', 5000n);
  assert.equal(sr.pending(), 0); assert.equal(sr.idle(), true); assert.equal(sr.counter(), 5000n); assert.equal(sr.pending(), 2);
});
