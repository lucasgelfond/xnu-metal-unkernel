// A fiber saved by Asyncify in one Worker's instance is continued in another's: node --test tests/smp/fiber.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CpuPool } from '../../host/smp/cpus.ts';
import { fiberHost } from './fiber-cpu.ts';

const dir = process.env.XNU_SMP_BUILD ?? fs.mkdtempSync(path.join(os.tmpdir(), 'xnu-smp-'));
execFileSync('bash', [new URL('../../tools/xnu-link/build-smp.sh', import.meta.url).pathname, dir, new URL('./fiber.c', import.meta.url).pathname], { stdio: 'inherit' });
// as boot-iter.sh: fpcast thunks and Asyncify with the one import that switches
execFileSync(process.env.WASM_OPT ?? 'wasm-opt', ['--enable-memory64', '--enable-bulk-memory', '--enable-sign-ext', '--enable-mutable-globals', '--enable-threads',
  '--enable-nontrapping-float-to-int', '--fpcast-emu', '--pass-arg=max-func-params@16', '--asyncify', '--pass-arg=asyncify-imports@host.fiber_switch', '-g',
  path.join(dir, 'fiber.wasm'), '-o', path.join(dir, 'fiber-async.wasm')], { stdio: 'inherit' });
const module = new WebAssembly.Module(fs.readFileSync(path.join(dir, 'fiber-async.wasm')));
const newMemory = () => new WebAssembly.Memory({ address: 'i64', initial: 64n, maximum: 16384n, shared: true } as any);
const FIBERS = 5, SIZE = 48 + 32768;

function setup() {
  const memory = newMemory(), { ex, step } = fiberHost(module, memory);
  const at = BigInt(ex.fibers.value), fibers = [];
  for (let i = 0; i < FIBERS; i++) { ex.fiber_init(i, 100 + i, 3 + i); fibers.push(at + BigInt(i * SIZE)); }
  return { memory, ex, step, fibers };
}
const results = (memory, fibers) => fibers.map((f) => { const v = new DataView(memory.buffer); return [v.getBigUint64(Number(f) + 24, true), v.getBigUint64(Number(f) + 32, true)]; });

test('fibers hop between Workers at every switch and compute what they compute in one', async (t) => {
  const one = setup();
  for (const f of one.fibers) while (!one.step(f));
  const want = results(one.memory, one.fibers);
  assert.ok(want.every(([d]) => d === 1n));
  for (const cpus of [2, 3]) {
    const many = setup(), turn = new SharedArrayBuffer(8), errors = [];
    const pool = new CpuPool({ entry: new URL('./fiber-cpu.ts', import.meta.url), payload: { module, memory: many.memory, turn, cpus, fibers: many.fibers }, onError: ((c, e) => { errors.push(`cpu${c}: ${e.message}`); Atomics.store(new Int32Array(turn), 1, 1); }) as any });
    for (let c = 0; c < cpus; c++) await pool.start(c);
    const steps = await Promise.all(Array.from({ length: cpus }, (_, c) => pool.wait(c)));
    await pool.stop();
    assert.deepEqual(errors, []);
    assert.deepEqual(results(many.memory, many.fibers), want);
    assert.ok(steps.every((n) => n > 100), `every Worker continued fibers: ${steps}`);
    t.diagnostic(`${cpus} Workers: ${steps.join(', ')} continuations`);
  }
});
