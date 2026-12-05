<script>
  import { onMount, flushSync } from 'svelte';
  import { Terminal } from '@xterm/xterm';
  import { FitAddon } from '@xterm/addon-fit';
  import '@xterm/xterm/css/xterm.css';
  import CodeBlock from './lib/CodeBlock.svelte';
  import Segmented from './lib/Segmented.svelte';
  import Progress from './lib/Progress.svelte';
  import { loadEngine } from './lib/engine.js';

  const SITE = 'https://xnu-metal-unkernel.lucasgelfond.online';
  const MAKE_DISK = `curl -fsSL ${SITE}/make-disk.sh | bash`;
  const q = new URLSearchParams(location.search);
  const gpu = q.get('gpu') === '1';

  // the boot mode for disks: Shell (single-user) or Full boot (multi-user); the last choice is remembered
  const stored = (() => { try { return localStorage.getItem('xnu-mode'); } catch { return null; } })();
  let mode = $state(q.has('multiuser') ? 'multi' : q.has('single') ? 'single' : stored === 'multi' ? 'multi' : 'single');
  $effect(() => { try { localStorage.setItem('xnu-mode', mode); } catch {} });

  let engine = $state(null);
  let loadError = $state(null);
  let source = $state(null);          // what booted: { kind: 'disk' | 'guest', name, size? }
  let chosen = $state.raw(null);      // a file chosen but not booted yet: the mode can still be set
  let phase = $state('idle');
  let runState = $state('idle');
  let status = $state('');
  let progress = $state(null);
  let started = $state(0), now = $state(0), endedAt = $state(0);
  let disk = $state(null);
  let frames = $state(0), screenContent = $state(false), gpuFrames = $state(0), bootMode = $state(null);
  let dragging = $state(false);
  let confirmClear = $state(false);
  let saved = $state.raw(null);       // the saved desktop for the chosen file: { bytes, savedAt, mib } (web/snapshot.mjs), or null
  let saving = $state(false), saveNote = $state('');
  let failedAt = $state('browser');   // the step a failed boot stopped in

  let screenEl, termEl, dropEl, runEl;
  let term, fit;

  const active = $derived(runState === 'running');
  const steps = $derived([
    { id: 'browser', label: 'Check browser' },
    { id: 'kernel', label: 'Download kernel' },
    ...(source?.kind === 'guest' ? [] : [{ id: 'disk', label: 'Open disk' }]),
    { id: 'boot', label: 'Start macOS' },
    { id: 'ready', label: source?.kind === 'guest' ? 'Program running' : 'Shell ready' },
  ]);
  const elapsed = $derived(started ? (endedAt || now) - started : 0);
  // the display: shown for programs and full boots, or once the guest draws something other than the test pattern
  const showScreen = $derived(frames > 0 && (source?.kind === 'guest' || bootMode === 'multi' || gpu || screenContent || gpuFrames > 0));
  const showProgress = $derived(phase !== 'idle');

  // engine events arrive from the Worker at any time; applied at once (tests read the page right after)
  function emit(kind, d) { flushSync(() => apply(kind, d)); }
  function apply(kind, d) {
    if (kind === 'status') {
      status = d.text;
      if (d.progress) progress = d.progress; else if (d.phase && d.phase !== 'kernel') progress = null;
    } else if (kind === 'phase') {
      if (d.phase === 'error' && phase !== 'error') failedAt = ['idle', 'done'].includes(phase) ? 'browser' : phase;
      phase = d.phase;
      if (d.phase === 'browser') { started = performance.now(); endedAt = 0; progress = null; frames = 0; screenContent = false; gpuFrames = 0; bootMode = null; }
      if (d.phase === 'ready' || d.phase === 'done' || d.phase === 'error' || d.phase === 'idle') endedAt = performance.now();
    } else if (kind === 'state') {
      runState = d.state;
    } else if (kind === 'frame') {
      frames = d.n; screenContent = d.content;
    } else if (kind === 'gpuFrame') {
      gpuFrames = d.n;
    } else if (kind === 'snapshot') {
      saving = false;
      saveNote = d.ok ? `Saved the desktop in ${(d.ms / 1000).toFixed(0)} s (${fmtSize(d.bytes)}). Next visit: choose the same image and Resume desktop` : `Not saved: ${d.error}`;
    } else if (kind === 'resume') {
      if (!d.ok) saveNote = `Not resumed (${d.why}); booting normally`;
    } else if (kind === 'mode') {
      bootMode = d.mode;
    } else if (kind === 'source') {
      source = { kind: d.kind, name: d.name, size: d.size };
      // the machine into view at once (its display sits below the steps)
      queueMicrotask(() => runEl?.scrollIntoView({ block: 'start', behavior: 'instant' }));
    }
  }

  onMount(() => {
    term = new Terminal({
      convertEol: true, scrollback: 10000, fontSize: 13, cursorBlink: true,
      fontFamily: "ui-monospace, 'SF Mono', Menlo, Consolas, monospace",
      theme: { background: '#141414', foreground: '#e6e6e6', cursor: '#e6e6e6', selectionBackground: '#3a4a6b' },
    });
    fit = new FitAddon();
    term.loadAddon(fit);
    term.open(termEl);
    const refit = () => { try { fit.fit(); } catch {} };
    refit();
    const ro = new ResizeObserver(refit);
    ro.observe(termEl);

    let alive = true;
    loadEngine().then(({ startXnu }) => {
      if (!alive) return;
      engine = startXnu({ screen: screenEl, term, emit, mode: () => mode });
      if (pending) { bootNow(pending); pending = null; } else engine.autostart();
    }).catch((e) => { loadError = `The page's engine didn't load (${e.message})`; });

    // the clock while a boot runs; the disk's counters as the Worker updates them
    const tick = setInterval(() => {
      now = performance.now();
      if (active) disk = window.xnu?.diskStats?.() ?? null;
    }, 200);
    // a file dropped anywhere else would navigate away from the page
    const stop = (e) => e.preventDefault();
    window.addEventListener('dragover', stop);
    window.addEventListener('drop', stop);
    return () => { alive = false; clearInterval(tick); ro.disconnect(); window.removeEventListener('dragover', stop); window.removeEventListener('drop', stop); term.dispose(); };
  });

  // choosing only selects; Boot starts it, in the mode set by then
  function choose(file) {
    if (!file) return;
    chosen = file; confirmClear = false; saved = null; saveNote = '';
    engine?.peekSnapshot?.(file).then((p) => { if (chosen === file) saved = p; }, () => {});
  }
  function resumeNow() { if (chosen) { if (saved?.mode) mode = saved.mode; const f = chosen; saved = null; chosen = null; engine.bootFile(f, { resume: true }); } }
  function saveNow() { saving = true; saveNote = ''; engine.saveMachine(); }
  const canSave = $derived(active && bootMode === 'multi' && gpuFrames > 0 && !!source && source.kind === 'disk');
  let pending = null;   // a boot asked for before the engine loaded
  function bootNow(file) {
    if (!file) return;
    if (!engine) { pending = file; return; }
    chosen = null; confirmClear = false;
    engine.bootFile(file);
  }
  function bootClick() { if (chosen) bootNow(chosen); else engine?.reboot(); }
  const onPick = (e) => { choose(e.currentTarget.files[0]); e.currentTarget.value = ''; };
  const onHook = (e) => { bootNow(e.currentTarget.files[0]); };
  function onDrop(e) { e.preventDefault(); dragging = false; choose(e.dataTransfer.files[0]); }
  function onDragOver(e) { e.preventDefault(); dragging = true; }
  function onDragLeave(e) { if (!dropEl.contains(e.relatedTarget)) dragging = false; }
  async function doClear() {
    confirmClear = false;
    await engine?.clear();
  }
  const fmtSize = (b) => (b >= 2 ** 30 ? `${(b / 2 ** 30).toFixed(1)} GB` : `${(b / 2 ** 20).toFixed(0)} MB`);
</script>

<main>
  <header>
    <h1>xnu-metal-unkernel</h1>
    <p class="lede">
      macOS’s kernel (XNU), compiled to WebAssembly, boots your Mac’s own macOS in this tab: macOS’s programs run on an
      emulated Arm CPU that translates them to WebAssembly as they go, and your disk image is read where it is, never
      uploaded.
    </p>
  </header>

  <section class="card step" aria-labelledby="step1">
    <div class="step-head">
      <span class="num" aria-hidden="true">1</span>
      <h2 id="step1">Make a disk image on your Mac</h2>
    </div>
    <p class="note">Paste this into Terminal. It copies your Mac’s macOS into a disk image on your Desktop, without a password</p>
    <CodeBlock code={MAKE_DISK} />
    <ul class="facts">
      <li>Needs an Apple silicon Mac and about 20 GB free while it runs</li>
      <li>Takes a few minutes and makes a 3–5 GB .dmg</li>
      <li>Asks for the standard system, or standard plus the Command Line Tools</li>
    </ul>
  </section>

  <section class="card step" aria-labelledby="step2">
    <div class="step-head">
      <span class="num" aria-hidden="true">2</span>
      <h2 id="step2">Open it here</h2>
    </div>

    <div class="mode">
      <span class="mode-label" id="mode-label">Boot</span>
      <Segmented label="Boot mode" bind:value={mode}
        options={[{ value: 'single', label: 'Shell', hint: 'single-user, seconds' }, { value: 'multi', label: 'Full boot', hint: 'all daemons, minutes' }]} />
    </div>

    <div class="drop" class:over={dragging} class:has={!!(chosen || source)} bind:this={dropEl}
      ondragenter={onDragOver} ondragover={onDragOver} ondragleave={onDragLeave} ondrop={onDrop} role="group" aria-label="Disk image">
      <svg class="drop-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M3 15h18"/><circle cx="17" cy="17.5" r="0.6" fill="currentColor"/>
      </svg>
      {#if chosen || source}
        {@const s = chosen || source}
        <p class="drop-title">{s.name}{#if s.size}<span class="dim"> {fmtSize(s.size)}</span>{/if}</p>
        <p class="drop-sub">{chosen ? 'Chosen, not booted yet' : 'Drop another image to switch'}</p>
      {:else}
        <p class="drop-title">Drop your disk image here</p>
        <p class="drop-sub">The .dmg from step 1, or a raw .img</p>
      {/if}
      <label class="btn pick" class:btn-primary={!chosen && !source} class:btn-secondary={!!(chosen || source)}>
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 5.5v-2a1 1 0 0 1 1-1h3l1.5 1.5h4.5a1 1 0 0 1 1 1v1"/><path d="M2.5 5.5h11l-1 7a1 1 0 0 1-1 .9h-7a1 1 0 0 1-1-.9z"/></svg>
        {chosen || source ? 'Choose another image…' : 'Choose disk image…'}
        <input id="pick" type="file" class="sr-only" onchange={onPick}
          aria-label="Choose a macOS disk image from make-disk.sh">
      </label>
      <!-- tests/browser: a file set here boots at once -->
      <input id="file" type="file" hidden onchange={onHook}>
    </div>

    <div class="actions">
      {#if chosen || source}
      <button class="btn" class:btn-primary={chosen || !active} class:btn-secondary={!chosen && active} type="button" onclick={bootClick} disabled={!engine}>
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.6-3.7"/><path d="M13 2.5v3h-3"/></svg>
        {chosen ? 'Boot' : active ? 'Restart' : 'Boot'}
      </button>
      {/if}
      {#if chosen && saved}
      <button id="resume" class="btn btn-secondary" type="button" onclick={resumeNow} disabled={!engine}>
        Resume desktop <span class="dim">saved {new Date(saved.savedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}, {fmtSize(saved.bytes)}</span>
      </button>
      {/if}
      <div class="clear">
        {#if confirmClear}
          <span class="confirm-text" id="confirm-text">Delete the changes this site saved for your disks?</span>
          <button class="btn btn-ghost btn-s" type="button" onclick={() => (confirmClear = false)}>Cancel</button>
          <button class="btn btn-danger-solid btn-s" type="button" onclick={doClear} aria-describedby="confirm-text">Delete changes</button>
        {:else}
          <button id="clear" class="btn btn-danger btn-s" type="button" onclick={() => (confirmClear = true)}>
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8"/></svg>
            Clear stored changes
          </button>
        {/if}
      </div>
    </div>
  </section>

  {#if loadError}<p class="error" role="alert">{loadError}</p>{/if}

  <section class="run" aria-label="The machine" bind:this={runEl}>
    {#if showProgress}
      <div class="card">
        <Progress {phase} {steps} {progress} {elapsed} {disk} {status} failed={phase === 'error'} {failedAt} />
      </div>
    {:else}
      <p id="status" class="idle-status" aria-live="polite">{status}</p>
    {/if}

    {#if canSave || saving || saveNote}
      <div class="card save">
        {#if saving}
          <p>Saving the desktop. The machine pauses for a few seconds and the screen may freeze; nothing is lost.</p>
        {:else}
          {#if canSave}<button id="save" class="btn btn-secondary" type="button" onclick={saveNow}>Save desktop for next visit</button>
            <p class="dim">Keeps this running desktop (about 1.3 GB) in this browser only, tied to this disk image, so the next visit can resume in about 5 s instead of booting. The machine pauses while it saves.</p>{/if}
          {#if saveNote}<p id="savenote">{saveNote}</p>{/if}
        {/if}
      </div>
    {/if}

    <div class="display" hidden={!showScreen}>
      <canvas id="screen" bind:this={screenEl} tabindex="0" aria-label="The guest’s display: click it to send keys and the pointer"></canvas>
    </div>
    <div class="term-wrap" class:waiting={!source}>
      <div id="term" bind:this={termEl}></div>
      {#if !source}<p class="term-empty">The console appears here once a disk boots</p>{/if}
    </div>
  </section>

  <footer>
    <p>
      Developers: the picker also takes a static Mach-O program, which boots as init from a RAM disk (tests/darwin).
      <a href="compat.html">Browser check</a>
    </p>
    <p>
      Open source: XNU, HFS+, libpthread and IOHIDFamily (APSL-2.0), libdispatch’s firehose buffer (Apache-2.0), the kwemu
      CPU emulator (GPL-2.0-or-later, its own module), AirWgsl for the GPU path (AGPL-3.0, its own module), unkernel’s
      network stack, xterm.js, fflate and Svelte (MIT). <a href="THIRD_PARTY_NOTICES.md">Licenses and sources</a>.
      No Apple software is served: the disk image is made from your own Mac.
    </p>
  </footer>
</main>

<style>
  main { max-width: 64rem; margin: 0 auto; padding: 2.5rem 1rem 3rem; display: grid; gap: 1.25rem; }
  header { display: grid; gap: 0.5rem; margin-bottom: 0.5rem; }
  h1 { font-size: 1.75rem; font-weight: 650; letter-spacing: -0.01em; }
  .lede { color: var(--text-2); max-width: 46rem; font-size: 15.5px; }

  .card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-l); padding: 1.25rem; }
  .step { display: grid; gap: 0.875rem; }
  .step-head { display: flex; align-items: center; gap: 0.625rem; }
  .num {
    width: 1.5rem; height: 1.5rem; border-radius: 50%; display: grid; place-items: center; flex: none;
    background: var(--accent-soft); color: var(--accent); font-size: 13px; font-weight: 650;
  }
  h2 { font-size: 1.0625rem; font-weight: 600; }
  .note { color: var(--text-2); font-size: 14px; }
  .facts { margin: 0; padding: 0; list-style: none; display: flex; flex-wrap: wrap; gap: 0.25rem 1.25rem; color: var(--text-3); font-size: 13px; }
  .facts li { display: flex; gap: 0.5rem; align-items: baseline; }
  .facts li::before { content: ''; width: 0.25rem; height: 0.25rem; border-radius: 50%; background: currentColor; flex: none; transform: translateY(-0.15em); }

  .mode { display: flex; align-items: center; gap: 0.75rem; flex-wrap: wrap; }
  .mode-label { font-size: 14px; font-weight: 500; color: var(--text-2); min-width: 2.5rem; }
  .mode :global(.track) { flex: 1; max-width: 26rem; }

  .drop {
    display: grid; justify-items: center; gap: 0.375rem; text-align: center;
    padding: 1.75rem 1rem; border: 1.5px dashed var(--border-strong); border-radius: var(--radius-l);
    background: var(--app-bg); transition: border-color 120ms ease, background-color 120ms ease;
  }
  .drop.over { border-color: var(--accent); background: var(--accent-soft); }
  .drop-icon { width: 2rem; height: 2rem; color: var(--text-3); margin-bottom: 0.25rem; }
  .drop.over .drop-icon { color: var(--accent); }
  .drop-title { font-weight: 550; font-size: 15px; overflow-wrap: anywhere; }
  .drop-sub { color: var(--text-3); font-size: 13px; margin-bottom: 0.5rem; }
  .dim { color: var(--text-3); font-weight: 400; }
  .pick { position: relative; }
  .pick:focus-within { outline: 2px solid var(--accent); outline-offset: 2px; }

  .actions { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; flex-wrap: wrap; }
  .clear { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; justify-content: flex-end; margin-left: auto; }
  .confirm-text { font-size: 13px; color: var(--text-1); }
  .error { color: var(--danger); font-size: 14px; }

  .save { display: grid; gap: 0.5rem; font-size: 14px; }
  .save .btn { justify-self: start; }
  .idle-status { color: var(--text-2); font-size: 14px; }
  .idle-status:empty { display: none; }
  .run { display: grid; gap: 0.75rem; scroll-margin-top: 0.75rem; }
  .display { position: relative; }
  .display[hidden] { display: none; }
  #screen { display: block; width: 100%; height: auto; border-radius: var(--radius-l); background: #000; outline: none; }
  #screen:focus-visible { box-shadow: 0 0 0 3px var(--focus); }
  .display :global(#gpuscreen) { position: absolute; left: 0; top: 0; width: 100%; height: auto; border-radius: var(--radius-l); pointer-events: none; }
  .display :global(#gpuscreen[hidden]) { display: none; }
  .term-wrap { position: relative; background: #141414; border-radius: var(--radius-l); padding: 0.625rem; border: 1px solid var(--border); }
  #term { height: min(70vh, 40rem); min-height: 16rem; }
  .term-wrap.waiting #term { height: 10rem; min-height: 0; }
  .term-empty { position: absolute; inset: 0; display: grid; place-items: center; color: oklch(0.6 0 0); font-size: 13px; pointer-events: none; }
  .term-wrap :global(.xterm-viewport) { scrollbar-width: thin; }

  footer { display: grid; gap: 0.5rem; margin-top: 0.75rem; color: var(--text-3); font-size: 13px; }

  @media (max-width: 40rem) {
    main { padding-top: 1.5rem; }
    .card { padding: 1rem; }
    .actions { flex-direction: column; align-items: stretch; }
    .actions > .btn { width: 100%; }
    .clear { justify-content: flex-start; margin-left: 0; }
  }
</style>
