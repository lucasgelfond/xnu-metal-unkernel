// Turn a linked module's memory into a shared one, after the link and after wasm-opt (docs/smp-plan-2.md, S0).
//
// The kernel's objects are compiled without wasm atomics (LLVM then marks them "-shared-mem" and wasm-ld refuses
// --shared-memory). Plain loads and stores are valid on a shared memory, so nothing has to be compiled again: only the
// memory's type changes. What runs on it at the same time is another matter (the kernel lock, port/smp).
//
//   node shared_memory.ts primary   IN OUT --max-mib 8192   the memory stays defined and exported: shared, with a maximum
//   node shared_memory.ts secondary IN OUT --max-mib 8192   for further instances (one per CPU): the memory is imported
//       (env.memory), and the data segments are dropped (an instance would write the kernel's initial data again)
//   node shared_memory.ts import    IN OUT --max-mib 8192   a module that imports its memory (kwemu): the import is shared
//   node shared_memory.ts import-nodata ...                 the same for further instances: data dropped, and
//       __stack_pointer exported (every CPU needs a stack of its own)
//
// Only the memory, data and (with them) export/import sections change; code and indices do not.
import fs from 'node:fs';

const td = new TextDecoder(), te = new TextEncoder();
export function readLeb(b, p) {
  let r = 0n, s = 0n, x;
  do { x = b[p++]; r |= BigInt(x & 127) << s; s += 7n; } while (x & 128);
  return [r, p];
}
export function leb(n) {
  n = BigInt(n);
  const o = [];
  do { const x = Number(n & 127n); n >>= 7n; o.push(n ? x | 128 : x); } while (n);
  return o;
}
export function sections(b) {
  if (b[0] !== 0 || b[1] !== 0x61 || b[2] !== 0x73 || b[3] !== 0x6d) throw new Error('not a wasm module');
  const out = [];
  for (let i = 8; i < b.length;) {
    const id = b[i], [n, j] = readLeb(b, i + 1);
    out.push({ id, body: b.subarray(j, j + Number(n)) });
    i = j + Number(n);
  }
  return out;
}
// limits at p: [flags, min, max or null, next]
function limits(b, p) {
  let min, max = null;
  const flags = b[p++];
  if (flags & 8) throw new Error('custom page size');
  [min, p] = readLeb(b, p);
  if (flags & 1) [max, p] = readLeb(b, p);
  return { flags, min, max, next: p };
}
function sharedLimits(l, maxPages) {
  if (l.min > maxPages) throw new Error(`initial memory ${l.min} pages is more than the maximum ${maxPages}`);
  if (l.max !== null && l.max < maxPages) maxPages = l.max;
  return [(l.flags & 4) | 3, ...leb(l.min), ...leb(maxPages)];   // bit 0 maximum, bit 1 shared, bit 2 64-bit
}
const name = (b, p) => { const [n, q] = readLeb(b, p); return [td.decode(b.subarray(q, q + Number(n))), q + Number(n)]; };
const nameBytes = (s) => { const u = te.encode(s); return [...leb(u.length), ...u]; };
const cat = (parts) => { const n = parts.reduce((a, p) => a + p.length, 0), o = new Uint8Array(n); let i = 0; for (const p of parts) { o.set(p, i); i += p.length; } return o; };

// an import section's entries as {module, name, kind, raw: descriptor bytes, limits?}
function importEntries(body) {
  let [count, p] = readLeb(body, 0);
  const out = [];
  for (let i = 0n; i < count; i++) {
    let mod, nm;
    [mod, p] = name(body, p);
    [nm, p] = name(body, p);
    const kind = body[p++], at = p;
    let lim = null;
    switch (kind) {
      case 0: [, p] = readLeb(body, p); break;
      case 1: p = limits(body, p + 1).next; break;
      case 2: lim = limits(body, p); p = lim.next; break;
      case 3: p += 2; break;
      case 4: [, p] = readLeb(body, p + 1); break;
      default: throw new Error(`import kind ${kind}`);
    }
    out.push({ mod, nm, kind, raw: body.subarray(at, p), lim });
  }
  return out;
}
const importBody = (es) => cat([leb(es.length), ...es.flatMap((e) => [nameBytes(e.mod), nameBytes(e.nm), [e.kind], e.raw])]);

// (the stack pointer is the first defined global: wasm-ld's __stack_pointer)
export function rewrite(b, mode, maxMiB) {
  const maxPages = BigInt(maxMiB) * 16n;
  const defined = mode === 'primary' || mode === 'secondary';
  const nodata = mode === 'secondary' || mode === 'import-nodata';
  if (!defined && mode !== 'import' && mode !== 'import-nodata') throw new Error(`mode ${mode}`);
  let secs = sections(b).map((s) => ({ ...s }));
  const find = (id) => secs.find((s) => s.id === id);
  if (mode === 'secondary' && find(8)) throw new Error('a start function: it would run again in every instance');
  // kwemu's start function is wasm-ld's __wasm_init_memory (an imported memory is not known to be zero, so it clears
  // .bss): only the first instance may run it
  if (mode === 'import-nodata') secs = secs.filter((s) => s.id !== 8);
  const mem = find(5);
  if (defined) {
    if (!mem) throw new Error('no memory section');
    const [n, p] = readLeb(mem.body, 0);
    if (n !== 1n) throw new Error(`${n} memories`);
    const lim = limits(mem.body, p), sh = sharedLimits(lim, maxPages);
    if (mode === 'primary') mem.body = Uint8Array.from([1, ...sh]);
    else {
      secs = secs.filter((s) => s !== mem);
      const entry = { mod: 'env', nm: 'memory', kind: 2, raw: Uint8Array.from(sh) };
      let imp = find(2);
      if (imp) imp.body = importBody([...importEntries(imp.body), entry]);
      else {   // after the type section
        imp = { id: 2, body: importBody([entry]) };
        secs.splice(secs.findIndex((s) => s.id > 2 || s.id === 1) + (find(1) ? 1 : 0), 0, imp);
      }
    }
  } else {
    const imp = find(2);
    const es = imp ? importEntries(imp.body) : [];
    const m = es.filter((e) => e.kind === 2);
    if (m.length !== 1) throw new Error(`${m.length} memory imports`);
    m[0].raw = Uint8Array.from(sharedLimits(m[0].lim, maxPages));
    imp.body = importBody(es);
  }
  if (nodata) {
    // memory.init / data.drop need the segments: wasm-ld emits only active ones here; a passive one is refused
    const data = find(11);
    if (data) {
      const [n, p] = readLeb(data.body, 0);
      if (n > 0n && data.body[p] === 1) throw new Error('passive data segments (memory.init): not handled');
      secs = secs.filter((s) => s.id !== 11);
      const dc = find(12);
      if (dc) dc.body = Uint8Array.from([0]);
    }
    const ex = find(7);
    let has = false;
    if (ex) {
      let [n, p] = readLeb(ex.body, 0);
      const start = p;
      for (let i = 0n; i < n; i++) { let nm; [nm, p] = name(ex.body, p); p++; [, p] = readLeb(ex.body, p); if (nm === '__stack_pointer') has = true; }
      if (!has && mode === 'import-nodata') {
        const imported = find(2) ? importEntries(find(2).body).filter((e) => e.kind === 3).length : 0;
        ex.body = cat([leb(n + 1n), ex.body.subarray(start), nameBytes('__stack_pointer'), [3], leb(imported)]);
      }
    }
  }
  return cat([b.subarray(0, 8), ...secs.flatMap((s) => [[s.id], leb(s.body.length), s.body])]);
}

if (process.argv[1] && import.meta.url === new URL(`file://${fs.realpathSync(process.argv[1])}`).href) {
  const [, , mode, inp, outp, ...rest] = process.argv;
  const i = rest.indexOf('--max-mib');
  if (!outp || i < 0) { console.error('usage: shared_memory.ts primary|secondary|import|import-nodata IN OUT --max-mib N'); process.exit(2); }
  const r = rewrite(fs.readFileSync(inp), mode, Number(rest[i + 1]));
  fs.writeFileSync(outp, r);
  console.log(`${mode}: ${outp}: ${r.length} bytes`);
}
