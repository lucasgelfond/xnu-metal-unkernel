// What a save and a load of a machine's memory cost the host: node --test tests/snapshot/memory.test.ts   (macOS; XNU_SNAP_MIB, default 256: what the 8 GiB hold)
// An 8 GiB WebAssembly memory (a desktop kernel's) of which a part is used. Pages nobody touched must be neither read (they would become resident) nor
// saved, and what is loaded must be the whole memory; a save copies nothing of the machine's size.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { saveSnapshot, openSnapshot, snapshotWriter, nonzeroRuns, memoryHash } from '../../tools/xnu-node/snapshot.ts';
import { touchedPages } from '../../tools/xnu-node/touched.ts';

const MiB = 1 << 20, footprint = () => { const m = execFileSync('footprint', ['-p', String(process.pid)], { encoding: 'utf8' }).match(/Footprint: ([\d.]+) (\w+)/); return Number(m[1]) * { KB: 1 / 1024, MB: 1, GB: 1024 }[m[2]]; };
const memory = (pages) => new WebAssembly.Memory({ initial: BigInt(pages), maximum: BigInt(pages), address: 'i64' } as any);
// like a kernel's: text and tables, pages of structures, long zero stretches; some pages touched and zero again
function fill(u8, mib) {
  const page = new Uint8Array(16384), n = mib * 64, all = u8.byteLength / 16384; let used = 0;
  for (let at = 100; used < n; at += 1 + crypto.randomInt(Math.max(2, Math.floor(all / n) * 60))) {   // islands of up to 60 pages
    for (let k = 0; k < 60 && used < n && at < all; k++, at++, used++) {
      page.fill(0); for (let i = 0; i < 16384; i += 8) if ((i >> 5) % 3) { page[i] = i * 7 + used; page[i + 1] = used >> 3; page[i + 4] = k; }
      crypto.randomFillSync(page, 0, 4096);
      u8.set(page, at * 16384);
    }
    if (at >= all - 100) at = 100 + crypto.randomInt(50);
  }
  for (let i = 0; i < 50; i++) u8.fill(0, (all - 1 - i) * 16384, (all - i) * 16384);   // touched, zero
}
test('pages that were touched are found, whatever they hold; nothing else is', () => {
  const m = memory(4096), u8 = new Uint8Array(m.buffer), want = new Set<number>();   // 256 MiB
  const before = touchedPages(m.buffer);
  assert.ok(before, 'the host says'); assert.equal(before.length, 16384); assert.equal(before.reduce((a, b) => a + b, 0), 0);
  for (let i = 0; i < 500; i++) { const p = crypto.randomInt(16384); u8[p * 16384 + crypto.randomInt(16384)] = i % 3; want.add(p); }
  const map = touchedPages(m.buffer);
  assert.deepEqual([...want].filter((p) => !map[p]), []);
  assert.equal(map.reduce((a, b) => a + b, 0), want.size);
  const a = nonzeroRuns(u8), b = nonzeroRuns(u8, null);   // (null: everything is read)
  assert.deepEqual(a, b); assert.equal(memoryHash(u8, a), memoryHash(u8, b));
});
test('grown memory, and memory at its last page', () => {
  const m = new WebAssembly.Memory({ initial: 16n, maximum: 4096n, address: 'i64' } as any);
  new Uint8Array(m.buffer)[5] = 1; m.grow(4000n);
  const u8 = new Uint8Array(m.buffer); u8[u8.length - 1] = 9; u8[200 * MiB] = 3;
  assert.deepEqual(nonzeroRuns(u8), [[0, 16384], [200 * MiB, 16384], [u8.length - 16384, 16384]]);
  assert.deepEqual(nonzeroRuns(u8, null), nonzeroRuns(u8));
});
test('nonzeroRuns handles > 4 GiB memories and offsets past 2^32', () => {
  const GiB = 1024 * MiB;
  const m = memory(73728), u8 = new Uint8Array(m.buffer);   // 4.5 GiB (73728 * 64 KiB)
  const p0 = 0, p1 = 4 * GiB - 16384, p2 = 4 * GiB, p3 = u8.byteLength - 16384;
  u8[p0 + 7] = 1; u8[p1 + 16383] = 2; u8[p2 + 4] = 3; u8[p3 + 100] = 4;
  assert.deepEqual(nonzeroRuns(u8), [[p0, 16384], [p1, 32768], [p3, 16384]]);
  // Also test unaligned byteOffset subarray
  const sub = new Uint8Array(new ArrayBuffer(65536), 3, 49152);
  sub[20000] = 0x5a;
  assert.deepEqual(nonzeroRuns(sub, null), [[16384, 16384]]);
});
test('8 GiB, partly used: what a save and a load make resident', async () => {
  const mib = Number(process.env.XNU_SNAP_MIB ?? 256), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snapmem-')), file = path.join(dir, 's');
  try {
    const f0 = footprint(), m = memory(131072), u8 = new Uint8Array(m.buffer);
    fill(u8, mib);
    const f1 = footprint(); let peak = 0; const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss / MiB); }, 5);
    const rss1 = process.memoryUsage().rss / MiB;
    const s = await saveSnapshot(file, { meta: { version: 2, memBytes: u8.byteLength }, memory: u8 }, { stamp: {} });
    clearInterval(timer);
    const f2 = footprint(), maxRss = process.resourceUsage().maxRSS / 1024;
    const o: any = openSnapshot(file, { stamp: {} });
    assert.equal(o.refused, undefined);
    const t = performance.now(), n = memory(131072), v8 = new Uint8Array(n.buffer);
    snapshotWriter(o)(v8);
    const tl = performance.now() - t, f3 = footprint();
    console.log(`  ${mib} MiB used of 8 GiB: footprint ${f0.toFixed(0)} -> ${f1.toFixed(0)} MiB filled -> ${f2.toFixed(0)} saved (most RSS ${maxRss.toFixed(0)}, before the save ${rss1.toFixed(0)}) -> ${f3.toFixed(0)} with a second memory loaded; ` +
      `saved in ${s.ms.toFixed(0)} ms, ${s.runs} runs, ${(s.packed / MiB).toFixed(0)} MiB, loaded in ${tl.toFixed(0)} ms`);
    assert.equal(memoryHash(v8), memoryHash(u8));
    for (let i = 0; i < 2000; i++) { const p = crypto.randomInt(524288) * 16384; assert.ok(Buffer.from(m.buffer, p, 16384).equals(Buffer.from(n.buffer, p, 16384))); }
    assert.ok(f2 - f1 < 150, `the save made ${(f2 - f1).toFixed(0)} MiB more resident`);
    assert.ok(maxRss - rss1 < 200, `at most ${(maxRss - rss1).toFixed(0)} MiB while it saved`);
    assert.ok(f3 - f2 < mib + 150);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
