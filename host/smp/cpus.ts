// CPUs 1.. as Workers (web) or worker_threads (Node). A skeleton: nothing in the one-CPU host imports it; the kernel's
// second CPU (docs/smp-plan-2.md, S1) is to use it through `xnu_host.cpu_start`.
//
//   const pool = new CpuPool({ entry, payload: { memory, module, ... }, onError });
//   pool.start(1);                     // not awaited: it comes up as a CPU does, and says so in shared memory
//   await pool.stop();
//
// entry: URL of a module that exports run(ctx); ctx = { cpu, ...payload }. It runs in the Worker until it returns or throws.
const NODE = typeof process !== 'undefined' && !!process.versions?.node;

export class CpuPool {
  entry: string;
  payload: any;
  onError: (cpu: number, e: Error) => void;
  onDone: (cpu: number, result: any) => void;
  workers: Map<number, any>;
  done: Map<number, Promise<any>>;
  constructor({ entry, payload, onError = (cpu, e) => { throw e; }, onDone = () => {} }: { entry: string | URL; payload: any; onError?: (cpu: number, e: Error) => void; onDone?: (cpu: number, result: any) => void }) {
    this.entry = String(entry); this.payload = payload; this.onError = onError; this.onDone = onDone;
    this.workers = new Map(); this.done = new Map();
  }
  async start(cpu: number) {
    if (this.workers.has(cpu)) throw new Error(`cpu ${cpu} runs already`);
    const url = new URL('./cpu-worker.ts', import.meta.url);
    const W: any = NODE ? (await import('node:worker_threads')).Worker : globalThis.Worker;
    const w = new W(url, NODE ? {} : { type: 'module', name: `cpu${cpu}` });
    this.workers.set(cpu, w);
    let finish;
    this.done.set(cpu, new Promise((r) => { finish = r; }));
    const on = (m) => {
      if (m.type === 'done') { finish(m.result); this.onDone(cpu, m.result); }
      if (m.type === 'error') { finish(undefined); this.onError(cpu, new Error(m.message)); }
      if (m.type === 'log') console.log(`[cpu${cpu}] ${m.text}`);
    };
    const fail = (e) => { finish(undefined); this.onError(cpu, e instanceof Error ? e : new Error(e.message ?? String(e))); };
    if (NODE) { w.on('message', on); w.on('error', fail); } else { w.onmessage = (e) => on(e.data); w.onerror = fail; }
    w.postMessage({ type: 'run', entry: this.entry, ctx: { ...this.payload, cpu } });
  }
  wait(cpu) { return this.done.get(cpu); }
  async stop() {
    await Promise.all([...this.workers.values()].map((w) => w.terminate()));
    this.workers.clear();
  }
}
