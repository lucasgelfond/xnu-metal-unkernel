// Visible function tables over a pipeline's linked functions (tables.metal) against the Mac's own Metal (tables-native.m). A table is a
// buffer: its size, then 1 + a function's place among the linked ones, 0 for none (gpu/metal2webgpu/guest/m2w_guest.c makes them).
//   node --test tests/gpu/tables.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { host, metallib, root, str, u64, done } from './harness.ts';

const metal = path.join(root, 'tests/gpu/tables.metal'), lib = metallib(metal), d = fs.mkdtempSync(path.join(os.tmpdir(), 'tables-')), native = path.join(d, 'n');
test.after(() => fs.rmSync(d, { recursive: true, force: true }));
execFileSync('clang', ['-fobjc-arc', '-O1', '-w', '-framework', 'Foundation', '-framework', 'Metal', '-o', native, path.join(root, 'tests/gpu/tables-native.m')], { stdio: ['ignore', 'pipe', 'pipe'] });
fs.mkdirSync(path.join(d, 'ref')); execFileSync(native, [metal, path.join(d, 'ref')], { stdio: ['ignore', 'pipe', 'pipe'] });
const floats = (b) => [...new Float32Array(Uint8Array.from(b).buffer)], k = Buffer.alloc(8); k.writeFloatLE(0.5);
async function run(name, linked, tables, args = false) {
  const H = await host(), P = H.process(); let id = 10;
  const fn = (n) => [10, ++id, 1, str(n), 1, 0, 3, str(''), u64(4), k, str('')];
  const ids = [], cmds: any[] = [[9, 1, H.put(lib), lib.length, H.alloc(65536), 65536]]; for (const l of linked) { cmds.push(fn(l)); ids.push(id); }
  cmds.push(fn(name)); const main = id, out = H.put(Buffer.from(Float32Array.from({ length: 16 }, (_, i) => i + 0.25).buffer));
  cmds.push([11, 500, main, ids.length, ...ids.flatMap((i) => [3, i])], [1, 501, 64, out]);
  const bind = [];
  for (const [index, f] of tables) {
    const words = Uint32Array.from([f.length, ...f.map((x) => (x ? linked.indexOf(x) + 1 : 0)), 0, 0, 0]), h = H.put(Buffer.from(words.buffer)); cmds.push([1, 510 + index, words.byteLength, h]);
    if (args) { const a = Buffer.alloc(16); a.writeBigUInt64LE(BigInt(h)); a.writeFloatLE(100, 8); bind.push([23, 2, index, u64(16), a]); } else bind.push([22, 2, index, 510 + index, 0]);
  }
  await P.run(...cmds); assert.deepEqual(P.problems(), []);
  await P.run([40], [41, 500], [22, 2, 1, 501, 0], ...bind, [42, 16, 1, 1, 16, 1, 1], [44]);
  assert.deepEqual(P.problems(), [], name); assert.deepEqual(H.drops(), {});
  const have = floats(H.u8.slice(out, out + 64)), want = floats(fs.readFileSync(path.join(d, 'ref', name)));
  assert.deepEqual(have, want, name);
}
test('a table bound, its size, functions with constants', () => run('direct', ['twice', 'plus', 'scaled'], [[0, ['plus', 'scaled', 'twice', '']]]));
test('a table in an argument buffer', () => run('inArguments', ['twice', 'plus', 'scaled'], [[0, ['scaled', 'plus']]], true));
test('tables of other types, no result, a reference', () => run('mixed', ['twice', 'store', 'two'], [[0, ['store']], [2, ['two', 'two']]]));
test('a table passed to a function of a table', () => run('nested', ['through', 'twice', 'plus'], [[0, ['twice', 'plus']], [2, ['through']]]));
done(test);
