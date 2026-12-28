// The Worker of one CPU (cpus.ts): load the entry module, run it, report.
const NODE = typeof process !== 'undefined' && !!process.versions?.node;
const port: any = NODE ? (await import('node:worker_threads')).parentPort : globalThis;
const run = async (m) => {
  if (m.type !== 'run') return;   // (other messages are for the host's own parts: host/aot.ts's channel port)
  try {
    const { run } = await import(m.entry);
    const result = await run({ ...m.ctx, log: (text) => port.postMessage({ type: 'log', text: String(text) }) });
    port.postMessage({ type: 'done', result });
  } catch (e) { port.postMessage({ type: 'error', message: String(e?.stack ?? e) }); }
};
if (NODE) port.on('message', run); else port.onmessage = (e) => run(e.data);
