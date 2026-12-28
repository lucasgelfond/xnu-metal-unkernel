// The host GPU of a browser Worker (host/gpu.ts on navigator.gpu): the kernel's Worker with one CPU, the GPU's own Worker
// (web/gpu-worker.ts) with several. startHostGpu -> { gpu, stats }.
import { gpuLostNotice, gpuBlocker } from './compat.ts';

// The devices this Worker gets from WebGPU (host/gpu.ts's one): report(why) when one is lost, nothing draws after that
let adapterFacts = null;   // the adapter's own description (vendor, architecture, device): a snapshot belongs to it
export function watchLoss(gpu, report) {
  const request = gpu.requestAdapter.bind(gpu);
  gpu.requestAdapter = async (...a) => {
    const ad = await request(...a), device = ad?.requestDevice.bind(ad);
    if (ad?.info) { const { vendor, architecture, device: dv, description } = ad.info; adapterFacts = { vendor, architecture, device: dv, description }; }
    if (ad) ad.requestDevice = async (...d) => { const dev = await device(...d); dev.lost.then((l) => report(l.message || l.reason || '')); return dev; };
    return ad;
  };
}

// The host GPU's shader-translation cache in IndexedDB: read whole before the boot (host/gpu.ts wants synchronous
// lookups), written back as translations come.
async function idbShaderCache(post) {
  const db = await new Promise<IDBDatabase>((res, rej) => {
    const r = indexedDB.open('xnu-wasm-gpu', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('shaders');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const map = new Map();
  const [keys, vals] = await new Promise<[IDBValidKey[], any[]]>((res, rej) => {
    const os = db.transaction('shaders').objectStore('shaders');
    const rk = os.getAllKeys(), rv = os.getAll();
    let k = null, v = null, got = 0;
    const done = () => { if (++got === 2) res([k, v]); };
    rk.onsuccess = () => { k = rk.result; done(); }; rk.onerror = () => rej(rk.error);
    rv.onsuccess = () => { v = rv.result; done(); }; rv.onerror = () => rej(rv.error);
  });
  for (let i = 0; i < keys.length; i++) map.set(keys[i], vals[i]);
  post({ type: 'status', text: `shader cache: ${map.size} translations` });
  return {
    get: (k) => map.get(k),
    recipes: () => [...map.keys()].filter((k) => k.startsWith('pipeline:')).map((k) => k.slice(9)),   // the WebGPU pipelines to make ahead
    recordPipeline(t) { this.set('pipeline:' + t, '1'); },
    keepDrop(name, json) { this.set('drop:' + name, json); },   // the first work of a kind that could not be done (local: IndexedDB xnu-wasm-gpu)
    set: (k, v) => { map.set(k, v); try { db.transaction('shaders', 'readwrite').objectStore('shaders').put(v, k); } catch {} },
    setMany(entries) {
      if (!entries.length) return;
      try {
        const os = db.transaction('shaders', 'readwrite').objectStore('shaders');
        for (const [k, v] of entries) { map.set(k, v); os.put(v, k); }
      } catch {
        for (const [k, v] of entries) map.set(k, v);
      }
    },
  };
}

export async function startHostGpu({ opts, env, post, print, flush, memory }) {
  const [{ createGpu }, aw, cache, pack] = await Promise.all([
    import('../host/gpu.ts'),
    fetch(opts.airwgslUrl).then((r) => (r.ok ? r.arrayBuffer() : null)).then((b) => b && new Uint8Array(b)).catch(() => null),
    idbShaderCache(post).catch(() => null),
    opts.cacheUrl ? fetch(opts.cacheUrl).then((r) => r.json()).catch((e) => { print(`[gpu] shader pack ${opts.cacheUrl}: ${e.message}\n`); return null; }) : Promise.resolve(null),
  ]);
  let shown = 0, shownAt = 0;
  // a pre-translated pack (gpu/metal2webgpu/scan/pretranslate.ts PACK.json): merged into the cache once
  if (cache && pack) {
    const toAdd = [];
    for (const [k, v] of Object.entries(pack)) if (!cache.get(k)) toAdd.push([k, v]);
    cache.setMany(toAdd);
    post({ type: 'status', text: `shader cache: ${toAdd.length} pre-translated added` });
  }
  watchLoss(navigator.gpu, (why) => { const t = gpuLostNotice(why); print(`[gpu] ${t}\n`); flush(); post({ type: 'status', text: t }); });
  const gpu = await createGpu({ gpu: navigator.gpu, memory, airwgsl: aw, log: ((t: any) => print(t + '\n')) as any, env,
    canvas: opts.canvas ?? null, cache,
    // the page counts frames (a message at most every 100 ms: the canvas itself needs none)
    onPresent: (w, h) => { shown++; const t = performance.now(); if (shown === 1 || t - shownAt > 100) { shownAt = t; post({ type: 'gpuFrame', width: w, height: h, n: shown }); } } })
    .catch((e) => { throw new Error(gpuBlocker({ state: 'error', detail: e.message })); });   // gone since the page's check
  post({ type: 'status', text: `host GPU: WebGPU${aw ? '' : ' (no shader translator)'}` });
  return { gpu, translator: !!aw, adapter: () => adapterFacts, stats: () => ({ ...gpu.stats, frames: gpu.frameRate(), drops: gpu.drops() }) };
}
