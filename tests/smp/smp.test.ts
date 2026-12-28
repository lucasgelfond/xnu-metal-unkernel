// port/smp with Workers: node --test tests/smp/smp.test.ts (builds smptest.c with tools/xnu-link/build-smp.sh).
// XNU_SMP_N scales the work (default 1), XNU_SMP_CPUS the CPUs (default 3), XNU_SMP_SEED the order of things,
// XNU_SMP_FUZZ=seed random delays and wake-ups inside the lock code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CpuPool } from '../../host/smp/cpus.ts';
import { clockBase } from '../../host/smp/clock.ts';
import { SmpArea } from '../../host/smp/layout.ts';
import { instance, rpcBuffer } from './cpu.ts';

const N = Number(process.env.XNU_SMP_N ?? 1), CPUS = Number(process.env.XNU_SMP_CPUS ?? 3), SEED = Number(process.env.XNU_SMP_SEED ?? 1);
const dir = process.env.XNU_SMP_BUILD ?? fs.mkdtempSync(path.join(os.tmpdir(), 'xnu-smp-'));
execFileSync('bash', [new URL('../../tools/xnu-link/build-smp.sh', import.meta.url).pathname, dir, new URL('./smptest.c', import.meta.url).pathname], { stdio: 'inherit' });
const module = new WebAssembly.Module(fs.readFileSync(path.join(dir, 'smptest.wasm')));

// one machine: CPU 0's instance here only sets up (Atomics.wait in this thread is allowed in Node); every CPU is a Worker
async function machine(jobs, setup: (ex?: any) => any = () => {}, timeoutMs = 60000) {
  const memory = new WebAssembly.Memory({ address: 'i64', initial: 64n, maximum: 16384n, shared: true } as any);
  const rpcSab = rpcBuffer(), go = new SharedArrayBuffer(16), g = new Int32Array(go);
  const { ex } = instance({ cpu: 0, module, memory, rpcSab });
  ex.xnu_smp_init(jobs.length);
  { const w = (new SmpArea(memory, ex.xnu_smp_area.value) as any).i32; w[27] = Number(process.env.XNU_SMP_FUZZ ?? 0); w[28] = Number(process.env.XNU_SMP_FAULT ?? 0); }
  setup(ex);
  const errors = [];
  const pool = new CpuPool({ entry: new URL('./cpu.ts', import.meta.url), payload: { module, memory, rpcSab, go, jobs }, onError: ((c, e) => errors.push(`cpu${c}: ${e.message}`)) as any });
  for (let c = 0; c < jobs.length; c++) await pool.start(c);
  while (Atomics.load(g, 1) < jobs.length && !errors.length) await new Promise((r) => setTimeout(r, 2));
  const t0 = performance.now();
  Atomics.store(g, 0, 1); Atomics.notify(g, 0);
  let timer;
  const late = new Promise((r) => { timer = setTimeout(() => r('late'), timeoutMs); });
  const results: any = await Promise.race([Promise.all(jobs.map((_, c) => pool.wait(c))), late]);
  clearTimeout(timer);
  const ms = performance.now() - t0;
  const area: any = new SmpArea(memory, ex.xnu_smp_area.value);
  const state = () => jobs.map((_, c) => `cpu${c} ${JSON.stringify(area.counters(c))} irq ${area.pending(c)}`).join('\n') + ` lock ${area.i32[0]} waiters ${area.i32[2]}`;
  await pool.stop();
  assert.deepEqual(errors, []);
  assert.notEqual(results, 'late', `stuck: ${state()}`);
  return { ex, memory, results, ms, area, u64: (n) => new DataView(memory.buffer).getBigUint64(Number(ex[n].value), true) };
}
const each = (f) => Array.from({ length: CPUS }, (_, c) => f(c));

test('the kernel lock: plain counters and the one-CPU words survive several CPUs', async (t) => {
  const n = 20000 * N;
  const m = await machine(each((c) => ['lock_hammer', n, SEED + c, 0]), (ex) => ex.setup_ctx());
  assert.equal(m.u64('plain_counter'), BigInt(n * CPUS));
  assert.equal(m.u64('lock_errors'), 0n);
  t.diagnostic(`${CPUS} CPUs, ${n} rounds each: ${m.ms.toFixed(0)} ms`);
});

test('the same with yields, idles, IPIs and user windows at random', async (t) => {
  const n = 3000 * N;
  const m = await machine(each((c) => ['lock_hammer', n, SEED + c, 1]), (ex) => ex.setup_ctx());
  assert.equal(m.u64('plain_counter'), BigInt(n * CPUS));
  assert.equal(m.u64('lock_errors'), 0n);
  t.diagnostic(`${m.ms.toFixed(0)} ms, ${JSON.stringify(m.area.counters(1))}`);
});

const moveJobs = (order, n) => [['mover', 1 << 30, SEED, order], ...Array.from({ length: CPUS - 1 }, (_, c) => ['user', n, SEED + 10 + c])];
async function moves(order, n) {
  // the mover stops when the users are done: the last to finish is the mover, stopped from here
  const jobs = moveJobs(order, n);
  const memory = new WebAssembly.Memory({ address: 'i64', initial: 64n, maximum: 16384n, shared: true } as any);
  const rpcSab = rpcBuffer(), go = new SharedArrayBuffer(16), g = new Int32Array(go);
  const { ex } = instance({ cpu: 0, module, memory, rpcSab });
  ex.xnu_smp_init(jobs.length); ex.moves_setup();
  { const w = (new SmpArea(memory, ex.xnu_smp_area.value) as any).i32; w[27] = Number(process.env.XNU_SMP_FUZZ ?? 0); w[28] = Number(process.env.XNU_SMP_FAULT ?? 0); }
  const errors = [];
  const pool = new CpuPool({ entry: new URL('./cpu.ts', import.meta.url), payload: { module, memory, rpcSab, go, jobs }, onError: ((c, e) => errors.push(`cpu${c}: ${e.message}`)) as any });
  for (let c = 0; c < jobs.length; c++) await pool.start(c);
  while (Atomics.load(g, 1) < jobs.length && !errors.length) await new Promise((r) => setTimeout(r, 2));
  Atomics.store(g, 0, 1); Atomics.notify(g, 0);
  const late = setTimeout(() => errors.push('late'), 60000);
  while (Atomics.load(g, 2) < jobs.length - 1 && !errors.length) await new Promise((r) => setTimeout(r, 5));
  Atomics.store(new Int32Array(memory.buffer, Number(ex.stop_moves.value), 1), 0, 1);
  const r = errors.length ? [] : await Promise.all(jobs.map((_, c) => pool.wait(c)));
  clearTimeout(late);
  await pool.stop();
  assert.deepEqual(errors, []);
  const area = new SmpArea(memory, ex.xnu_smp_area.value);
  return { lost: n * (CPUS - 1) - Number(ex.sum_all()), moved: r[0], faults: r.slice(1), counters: jobs.map((_, c) => area.counters(c)) };
}

test('page moves, break before make: no store of another CPU is lost', async (t) => {
  const m = await moves(0, 3000000 * N);
  t.diagnostic(JSON.stringify(m));
  assert.ok(m.moved > 50, 'pages moved while users ran');
  assert.equal(m.lost, 0);
});
for (const [order, what] of [[1, "today's order (copy, new entry, flush)"], [2, 'no shootdown']]) {
  test(`control: page moves with ${what} lose stores (so the test above can fail)`, async (t) => {
    let m;
    for (let i = 0; i < 4; i++) { m = await moves(order, 3000000); if (m.lost > 0) break; }
    t.diagnostic(JSON.stringify(m));
    assert.ok(m.lost > 0);
  });
}

test('idle CPUs are woken by IPIs: a token goes round', async (t) => {
  const rounds = 300 * N;
  const m = await machine(each(() => ['ring', rounds]));
  assert.ok(m.results.every((x) => x >= rounds * CPUS));
  t.diagnostic(`${(1000 * m.ms / (rounds * CPUS)).toFixed(1)} us a hop (idle wake-up, lock hand-over)`);
});

test('a holder that waits for another holder yields the lock (WFE)', async () => {
  const m = await machine([['pingpong', 300 * N, 0], ['pingpong', 300 * N, 1]]);
  assert.deepEqual(m.results, [300 * N, 300 * N]);
});

test('host calls from lock holders are made by CPU 0, also while it waits for the lock or runs user code', async () => {
  const n = 500 * N;
  const m = await machine([['lock_hammer', 4000 * N, SEED, 1], ...Array.from({ length: CPUS - 1 }, (_, c) => ['rpc_hammer', n, 1000 * c])], (ex) => ex.setup_ctx());
  assert.deepEqual(m.results.slice(1), Array(CPUS - 1).fill(0));
});

test('the virtual clock jumps only when every CPU idles, to the first deadline', async () => {
  const m = await machine(each((c) => ['idle_until', BigInt(1000 * (c + 1))]));
  assert.equal(m.area.skew, BigInt(1000 * CPUS));
});

test('the counter is monotonic across CPUs', async () => {
  const clock = new SharedArrayBuffer(16), memory = new WebAssembly.Memory({ address: 'i64', initial: 64n, maximum: 16384n, shared: true } as any);
  const pool = new CpuPool({ entry: new URL('./cpu.ts', import.meta.url), payload: { module, memory, rpcSab: rpcBuffer(), clock, clockBase: clockBase(), n: 50000 } });
  for (let c = 0; c < CPUS; c++) await pool.start(c);
  const r = await Promise.all(each((c) => pool.wait(c)));
  await pool.stop();
  // `last` is stored after the read, so another CPU's older value may overwrite a newer one, never the other way round for the reader
  assert.deepEqual(r, each(() => 0));
});
