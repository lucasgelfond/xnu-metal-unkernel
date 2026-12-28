// The host GPU's own Worker, for a kernel on several CPUs (host/smp/gpu-channel.ts): it makes the GPU calls the CPUs ask
// for from its event loop, which nothing else blocks, so read-backs complete and the canvas shows frames.
// Messages in: { type: 'start', gpu: { airwgslUrl, canvas, cacheUrl }, env, sab }, { type: 'memory', memory },
// { type: 'gpuStats' }. Out: { type: 'ready', translator }, { type: 'failed', message }, { type: 'print', text } and, for
// the page, status, gpuFrame, gpuStats.
import { startHostGpu } from './gpu-host.ts';
import { serveGpu } from '../host/smp/gpu-channel.ts';

const post = (m: any, _transfer?: Transferable[]) => self.postMessage(m);
let pending = '';
const flush = () => { if (pending) { post({ type: 'print', text: pending }); pending = ''; } };
const print = (s) => { pending += s; if (pending.length > 4096 || s.includes('\n')) flush(); };
let memory = null, h = null, textures = null;
self.onmessage = async ({ data: m }) => {
  if (m.type === 'memory') { memory = m.memory; return; }
  if (m.type === 'gpuStats') { post({ type: 'gpuStats', stats: h?.stats() ?? null }); return; }
  // a saved machine (web/snapshot.ts; the page's kernel Worker calls these through web/worker.ts): the state in pieces, a texture at a time
  if (m.type === 'gpuIdle') { await h.gpu.idle(); post({ type: 'gpuReply', id: m.id }); return; }
  if (m.type === 'gpuSave') {
    try {
      const s = await h.gpu.save();
      if (s.refused) { post({ type: 'gpuReply', id: m.id, refused: s.refused }); return; }
      textures = s.textures();
      post({ type: 'gpuReply', id: m.id, json: s.json, blobs: s.blobs, textureBytes: s.textureBytes, textureCount: s.textureCount, ms: s.ms });
    } catch (e) { post({ type: 'gpuReply', id: m.id, error: String(e?.message ?? e) }); }
    return;
  }
  if (m.type === 'gpuTexture') {
    try {
      const r = await textures.next();
      if (r.done) textures = null;
      post({ type: 'gpuReply', id: m.id, done: !!r.done, value: r.value }, r.value && r.value.buffer instanceof ArrayBuffer ? [r.value.buffer] : []);
    } catch (e) { post({ type: 'gpuReply', id: m.id, error: String(e?.message ?? e) }); }
    return;
  }
  if (m.type === 'gpuLoad') {
    try { await h.gpu.load({ json: m.json, blob: (i) => m.blobs[i] }); post({ type: 'gpuReply', id: m.id }); } catch (e) { post({ type: 'gpuReply', id: m.id, error: String(e?.message ?? e) }); }
    return;
  }
  if (m.type === 'gpuShow') { h?.gpu.showAgain(); return; }
  if (m.type !== 'start') return;
  try {
    h = await startHostGpu({ opts: m.gpu, env: m.env, post, print, flush, memory: () => memory.buffer });
    post({ type: 'ready', translator: h.translator, adapter: h.adapter(), facts: h.gpu.facts });
    await serveGpu(m.sab, h.gpu, (t) => print(t + '\n'));
  } catch (e) { flush(); post({ type: 'failed', message: String(e?.stack ?? e) }); }
};
