// A whole-function module from the compile Worker for a kernel on a SHARED memory (caps bit 3): it imports env.memory shared (a plain
// memory is refused), with the interrupt word polled atomically; and for a plain memory the other way round.
//   node tests/aot/shared-module.test.ts KWEMU_SHARED.wasm KWEMU_PLAIN.wasm     (kwemu built -Dkwemu-atomics for the shared one; any for the plain)
import { Worker, MessageChannel } from 'node:worker_threads';
import fs from 'node:fs'; import assert from 'node:assert/strict';
import { build } from '../../host/aot-spec.ts';
const [sharedPath, plainPath] = process.argv.slice(2);
if (!sharedPath || !plainPath) { console.log('usage: shared-module.test.ts SHARED_KWEMU PLAIN_KWEMU'); process.exit(2); }
const spec = build({ ents: [0x180001000], alts: [], runs: [{ pc: 0x180001000, n: 2, at: 0 }], words: Uint32Array.from([0x91000400, 0xd65f03c0]) }); // add x0, x0, #1; ret

async function module_(kwPath, shared) {
  const w = new Worker(new URL('../../host/aot-worker.ts', import.meta.url));
  const ch = new MessageChannel();
  w.postMessage({ init: { kwemu: await WebAssembly.compile(fs.readFileSync(kwPath)), caps: 1 | 16 | 32 | 128 | (shared ? 8 : 0), shared, mem32: false, env: { XNU_AOT_CACHE: '0' } } });
  w.postMessage({ attach: 0, port: ch.port1 }, [ch.port1]);
  const got = new Promise<any>((res, rej) => { ch.port2.on('message', (m) => { if (m.t === 'module') res(m); if (m.t === 'err') rej(new Error(m.text)); }); w.on('message', (m) => m.err && rej(new Error(m.err))); w.on('error', rej); });
  ch.port2.postMessage({ t: 'spec', cpu: 0, spec });
  const m = await got; await w.terminate(); ch.port2.close();
  return m;
}
const inst = (m, mem) => {
  const g = (v, t) => new WebAssembly.Global({ value: t }, t === 'i64' ? BigInt(v) : Number(v));
  const tab = () => new WebAssembly.Table({ element: 'anyfunc', initial: 8n, address: 'i64' } as any);
  return new WebAssembly.Instance(m.module, { env: { memory: mem, table: tab(), aot: tab(), base: g(0, 'i64'), link: g(0, 'i64'), tbase: g(1, 'i64') } });
};
const mk = (shared) => new WebAssembly.Memory({ initial: 1n, maximum: 131072n, address: 'i64', shared } as any);
const s = await module_(sharedPath, true);
assert.equal(s.n, 1);
inst(s, mk(true));
assert.throws(() => inst(s, mk(false)), WebAssembly.LinkError, 'a shared-memory module must refuse a plain memory');
const p = await module_(plainPath, false);
inst(p, mk(false));
assert.throws(() => inst(p, mk(true)), WebAssembly.LinkError, 'a plain-memory module must refuse a shared memory');
console.log('aot shared-memory import variant: ok');
