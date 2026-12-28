<script>
  // What web/compat.ts finds in this browser (window.compatResult for tests/browser/compat-matrix.ts)
  import { onMount } from 'svelte';
  import { loadCompat } from './lib/engine.ts';
  let rows = $state([]);
  let verdict = $state('Checking this browser…');
  let ok = $state(null);
  onMount(async () => {
    const { probePage, plan, probeInWorker, workerBlockers, pickDram, gpuBlocker } = await loadCompat();
    const q = new URLSearchParams(location.search);
    const p = probePage();
    const pl = plan(q, {}, p);
    const w = await probeInWorker({ memory: q.get('probe') === 'memory' });
    const gpu = await probeInWorker({ gpu: true });
    const noGpu = gpuBlocker(gpu);
    const block = [...pl.blockers, ...(w.error ? [w.error] : workerBlockers(w))];
    const out = [];
    const row = (k, v, good) => out.push({ k, v: typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v ?? '–'), good });
    row('Kernel build', `${pl.build}: ${pl.kernelUrl}${pl.build === 'w32' ? ' (32-bit memory)' : ''}`);
    row('Guest RAM', `${pickDram({}, p).mib} MiB`);
    for (const k of ['memory64', 'table64', 'simd', 'bulkMemory', 'crossOriginIsolated', 'sharedArrayBuffer', 'moduleWorker', 'webgpu', 'offscreenCanvas'])
      row(k, p[k], k === 'webgpu' || k === 'offscreenCanvas' || k.startsWith('memory64') || k === 'table64' || k === 'simd' ? undefined : !!p[k]);
    for (const k of ['atomicsWait', 'opfsSync', 'fileReaderSync', 'webgpuAdapter', 'memoryMiB']) row(`Worker: ${k}`, w[k]);
    row('Desktop (WebGPU)', noGpu ?? `Yes, on ${[gpu.vendor, gpu.architecture].filter(Boolean).join(' ') || 'this GPU'}`, !noGpu);
    row('Device memory', p.deviceMemoryGiB ? `${p.deviceMemoryGiB} GiB` : 'Unknown');
    row('Browser', p.userAgent);
    rows = out;
    ok = !block.length;
    verdict = block.length ? `No: ${block.join('; ')}` : `Yes, with the ${pl.build === 'w32' ? '32-bit-memory' : 'memory64'} kernel${noGpu ? '; but no desktop, only Shell and Full boot to a text console (see below)' : ', desktop included'}`;
    window.compatResult = { page: p, plan: pl, worker: w, gpu, noGpu, blockers: block };
  });
</script>

<main>
  <h1>Can this browser run xnu-metal-unkernel?</h1>
  <p id="verdict" class:ok={ok === true} class:bad={ok === false} aria-live="polite">{verdict}</p>
  {#if rows.length}
    <table>
      <tbody>
        {#each rows as r (r.k)}
          <tr><th scope="row">{r.k}</th><td class:ok={r.good === true} class:bad={r.good === false}>{r.v}</td></tr>
        {/each}
      </tbody>
    </table>
  {/if}
  <p><a href="./">Back to xnu-metal-unkernel</a></p>
</main>

<style>
  main { max-width: 45rem; margin: 0 auto; padding: 2.5rem 1rem; display: grid; gap: 1rem; }
  h1 { font-size: 1.5rem; font-weight: 650; }
  #verdict { font-size: 16px; color: var(--text-2); }
  table { border-collapse: collapse; width: 100%; font-size: 14px; font-variant-numeric: tabular-nums; }
  th, td { text-align: left; border-top: 1px solid var(--border); padding: 0.5rem 0.75rem 0.5rem 0; vertical-align: top; overflow-wrap: anywhere; }
  th { font-weight: 500; color: var(--text-2); width: 38%; }
  .ok { color: var(--ok); }
  .bad { color: var(--danger); }
</style>
