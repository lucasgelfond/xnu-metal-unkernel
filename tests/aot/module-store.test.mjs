// A translated module is stored (host/aot-worker.mjs, XNU_AOT_DIR) and found again by the hash of its spec: a second Worker over the same
// directory gets the same functions and descriptor from the store ("stored"), a changed spec or another kwemu is a miss.
//   node tests/aot/module-store.test.mjs KWEMU.wasm [OTHER_KWEMU.wasm]
import { Worker, MessageChannel } from 'node:worker_threads';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import assert from 'node:assert/strict';
import { build } from '../../host/aot-spec.mjs';
const [kw, kw2] = process.argv.slice(2);
if (!kw) { console.log('usage: module-store.test.mjs KWEMU.wasm [OTHER_KWEMU.wasm]'); process.exit(2); }
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aotmod-'));
const mk = (w1) => build({ ents: [0x180001000], alts: [], runs: [{ pc: 0x180001000, n: 2, at: 0 }], words: Uint32Array.from([w1, 0xd65f03c0]) });
async function once(kwPath, spec) {
  const w = new Worker(new URL('../../host/aot-worker.mjs', import.meta.url));
  const ch = new MessageChannel();
  w.postMessage({ init: { kwemu: fs.readFileSync(kwPath), caps: 1 | 16 | 32 | 128, shared: false, mem32: false, env: { XNU_AOT_DIR: dir } } });
  w.postMessage({ attach: 0, port: ch.port1 }, [ch.port1]);
  const got = new Promise((res, rej) => { ch.port2.on('message', (m) => { if (m.t === 'module') res(m); if (m.t === 'err') rej(new Error(m.text)); }); w.on('message', (m) => m.err && rej(new Error(m.err))); w.on('error', rej); });
  ch.port2.postMessage({ t: 'spec', cpu: 0, spec });
  const m = await got; await new Promise((r) => setTimeout(r, 300)); await w.terminate(); ch.port2.close();
  return m;
}
const a = await once(kw, mk(0x91000400));
assert.equal(a.stored, false);
assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('mod-')), 'the module was stored');
const b = await once(kw, mk(0x91000400));
assert.equal(b.stored, true, 'same spec, same kwemu: from the store');
assert.deepEqual([...b.desc], [...a.desc]); assert.equal(b.n, a.n); assert.equal(b.bytes, a.bytes);
const c = await once(kw, mk(0x91000800));
assert.equal(c.stored, false, 'other code: a miss');
if (kw2) assert.equal((await once(kw2, mk(0x91000400))).stored, false, 'another kwemu: a miss');
fs.rmSync(dir, { recursive: true });
console.log('aot module store: ok');
