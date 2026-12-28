// The snapshot file and its commit (tools/xnu-node/snapshot.ts), with made-up machines, no boot: node tests/snapshot/format.test.ts
// Round trips, every kind of mismatch refused, damage refused, and SIGKILL at random points of saves and loads (XNU_SNAP_KILLS, default 60):
// what is accepted afterwards is one machine: the memory and the disk of the same save.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { saveSnapshot, saveSnapshotSync, openSnapshot, takeSnapshot, readSnapshotJit, readSnapshotGpu, readSnapshotPlanes, snapshotWriter, memoryHash } from '../../tools/xnu-node/snapshot.ts';
import { flowsOf, resetFlows, resumeWaitMs } from '../../host/snapshot.ts';

const self = fileURLToPath(import.meta.url);
const MEM = 24 << 20, stamp = { kernel: 'k1', kwemu: 'e1', host: 'h1', dramMiB: 1024 };
function machine(n) {   // memory and disk that name the save they belong to
  const memory = new Uint8Array(MEM);
  for (let i = 0; i < 40; i++) crypto.createHash('sha512').update(`${n}/${i}`).digest().copy(memory, ((i * 7919) % (MEM >> 16)) * 65536 + 100);
  new DataView(memory.buffer).setUint32(0, n); memory.fill(n & 255, 5 << 20, 9 << 20);
  return { meta: { version: 2, to: '1', memBytes: MEM }, memory, jit: [[7, new Uint8Array([1, 2, 3])], [9, new Uint8Array([n & 255])]],
    gpu: { json: JSON.stringify({ n }), blobs: [new Uint8Array(1000).fill(n & 255), new Uint8Array(0)], textures: async function* () { yield new Uint8Array(70000).fill(3); } }, planes: [null, { layer: 1, image: { rgba: new Uint8Array([n & 255, 2, 3, 4]) }, seq: 5n }] };
}
function writeDisk(file, n) {
  const fd = fs.openSync(file, fs.existsSync(file) ? 'r+' : 'w+'), b = Buffer.alloc(1 << 20, n & 255);
  b.writeUInt32BE(n); fs.writeSync(fd, b, 0, b.length, 0); fs.writeSync(fd, b, 0, 4096, 40 << 20); fs.closeSync(fd);
}
const diskId = (file) => { const b = Buffer.alloc(4), fd = fs.openSync(file, 'r'); fs.readSync(fd, b, 0, 4, 0); fs.closeSync(fd); return b.readUInt32BE(); };
const load = (s) => { const u8 = new Uint8Array(MEM); snapshotWriter(s)(u8); return u8; };

if (process.argv[2] === 'saver') {   // saves machines 1, 2, 3... until killed
  const [, , , dir, mode] = process.argv;
  for (let n = 1; ; n++) {
    writeDisk(path.join(dir, 'd.img'), n);
    await saveSnapshot(path.join(dir, 's'), machine(n), { diskFile: path.join(dir, 'd.img'), diskMode: mode, stamp });
    process.stdout.write('.');
  }
} else if (process.argv[2] === 'loader') {   // loads one, then "runs the guest": writes the disk
  const [, , , dir] = process.argv, d = path.join(dir, 'd.img');
  process.stdout.write('.');
  const s: any = openSnapshot(path.join(dir, 's'), { stamp, diskFile: d });
  if (!s.refused) { load(s); takeSnapshot(s, d); fs.writeFileSync(path.join(dir, 'ran'), String(diskId(d))); }
  for (let n = 1000; ; n++) writeDisk(d, n);
} else {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'snap-'));
  process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
  const fresh = (n) => { const dir = fs.mkdtempSync(path.join(tmp, 'c')); writeDisk(path.join(dir, 'd.img'), n); return { dir, s: path.join(dir, 's'), d: path.join(dir, 'd.img') }; };

  for (const diskMode of ['clone', 'inplace', 'none']) test(`round trip, ${diskMode}`, async () => {
    const c = fresh(5), m = machine(5), diskFile = diskMode === 'none' ? null : c.d;
    await saveSnapshot(c.s, m, { diskFile, diskMode, stamp, extra: { tail: 'x' } });
    const s: any = openSnapshot(c.s, { stamp, diskFile });
    assert.equal(s.refused, undefined);
    assert.equal(memoryHash(load(s)), memoryHash(m.memory));
    assert.deepEqual(readSnapshotJit(s).map(([k, b]) => [k, [...b]]), [[7, [1, 2, 3]], [9, [5]]]);
    const g: any = readSnapshotGpu(s); assert.equal(g.json, '{"n":5}'); assert.deepEqual([0, 1, 2].map((i) => g.blob(i)).map((b) => [b.length, b[0]]), [[1000, 5], [0, undefined], [70000, 3]]); g.close(); assert.deepEqual(readSnapshotPlanes(s), m.planes);
    if (diskMode === 'clone') writeDisk(c.d, 6);
    takeSnapshot(s, diskFile);
    if (diskFile) assert.equal(diskId(c.d), 5);
    assert.equal(fs.existsSync(c.s), diskMode !== 'inplace');
    assert.deepEqual(fs.readdirSync(c.dir).filter((f) => f.endsWith('.part')), []);
  });
  test('saved synchronously (the kernel\'s synchronous loop waits for no Promise); with GPU textures refused, nothing left', () => {
    const c = fresh(4), { gpu, ...m } = machine(4);
    const r = saveSnapshotSync(c.s, m, { diskFile: c.d, stamp });
    assert.ok(!(r instanceof Promise) && r.raw > 0);
    const s: any = openSnapshot(c.s, { stamp, diskFile: c.d });
    assert.equal(s.refused, undefined); assert.equal(memoryHash(load(s)), memoryHash(m.memory)); assert.equal(readSnapshotGpu(s), null);
    const before = fs.readdirSync(c.dir).sort();
    assert.throws(() => saveSnapshotSync(c.s, machine(5), { diskFile: c.d, stamp }), /asynchronously/);
    assert.deepEqual(fs.readdirSync(c.dir).sort(), before);
  });
  test('a stamp that differs, or has one field more or less, is refused', async () => {
    const c = fresh(1);
    await saveSnapshot(c.s, machine(1), { diskFile: c.d, stamp });
    for (const st of [{ ...stamp, kernel: 'k2' }, { ...stamp, dramMiB: 2048 }, { ...stamp, gpu: 'x' }, { kernel: 'k1' }, undefined]) assert.match((openSnapshot(c.s, { stamp: st, diskFile: c.d }) as any).refused, /another machine/);
    assert.match((openSnapshot(c.s, { stamp, diskFile: null }) as any).refused, /disk/);
  });
  test('inplace: a disk used, replaced or restored with its old times is refused', async () => {
    const c = fresh(1);
    await saveSnapshot(c.s, machine(1), { diskFile: c.d, diskMode: 'inplace', stamp });
    const st = fs.statSync(c.d), keep = fs.readFileSync(c.d);
    writeDisk(c.d, 2); fs.utimesSync(c.d, st.atime, st.mtime);
    assert.match((openSnapshot(c.s, { stamp, diskFile: c.d }) as any).refused, /disk changed/);
    fs.writeFileSync(c.d + '2', keep);
    assert.match((openSnapshot(c.s, { stamp, diskFile: c.d + '2' }) as any).refused, /disk changed/);
  });
  test('clone: a saved disk that was written or is gone is refused', async () => {
    const c = fresh(1);
    await saveSnapshot(c.s, machine(1), { diskFile: c.d, stamp });
    const own = path.join(c.dir, fs.readdirSync(c.dir).find((f) => f.endsWith('.disk')));
    writeDisk(own, 3);
    assert.match((openSnapshot(c.s, { stamp, diskFile: c.d }) as any).refused, /disk changed/);
    fs.rmSync(own);
    assert.match((openSnapshot(c.s, { stamp, diskFile: c.d }) as any).refused, /gone/);
  });
  test('inplace: one snapshot is resumed once', async () => {
    const c = fresh(1);
    await saveSnapshot(c.s, machine(1), { diskFile: c.d, diskMode: 'inplace', stamp });
    const a: any = openSnapshot(c.s, { stamp, diskFile: c.d }), b: any = openSnapshot(c.s, { stamp, diskFile: c.d });
    takeSnapshot(a, c.d);
    assert.throws(() => takeSnapshot(b, c.d));
  });
  test('damage: any flipped byte and any truncation is refused', async () => {
    const c = fresh(1);
    await saveSnapshot(c.s, machine(1), { stamp });
    const good = fs.readFileSync(c.s);
    const at = [0, 8, 9, 12, 13, good.length - 1, good.length - 33, ...Array.from({ length: 60 }, () => crypto.randomInt(good.length))];
    for (const i of at) { const b = Buffer.from(good); b[i] ^= 1 << crypto.randomInt(8); fs.writeFileSync(c.s, b); assert.ok((openSnapshot(c.s, { stamp }) as any).refused, `byte ${i}`); }
    for (const n of [0, 5, 12, 44, 100, good.length - 1, good.length - 32, crypto.randomInt(good.length)]) { fs.writeFileSync(c.s, good.subarray(0, n)); assert.ok((openSnapshot(c.s, { stamp }) as any).refused, `cut to ${n}`); }
    fs.writeFileSync(c.s, good);
    assert.equal((openSnapshot(c.s, { stamp }) as any).refused, undefined);
  });
  const KILLS = Number(process.env.XNU_SNAP_KILLS ?? 60);
  const child = async (dir, args, ms) => {
    const p = spawn(process.execPath, [self, ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
    await once(p.stdout, 'data');
    await new Promise((r) => setTimeout(r, ms));
    p.kill('SIGKILL'); await once(p, 'exit');
  };
  for (const mode of ['clone', 'inplace']) test(`SIGKILL while saving (${mode}): memory and disk of one save, or refused`, async () => {
    let ok = 0, refused = 0;
    const c = fresh(0);
    for (let i = 0; i < KILLS; i++) {
      await child(c.dir, ['saver', c.dir, mode], crypto.randomInt(400));
      const s: any = openSnapshot(c.s, { stamp, diskFile: c.d });
      if (s.refused) { refused++; continue; }
      const u8 = load(s), n = new DataView(u8.buffer).getUint32(0);
      takeSnapshot(s, c.d);
      assert.equal(diskId(c.d), n, 'memory and disk of different saves'); ok++;
    }
    console.log(`  ${mode}: ${ok} accepted, ${refused} refused`);
    assert.ok(mode === 'clone' ? ok === KILLS : ok + refused === KILLS);
  });
  test('SIGKILL while loading (inplace): never resumable after the guest could have written', async () => {
    let again = 0, gone = 0;
    for (let i = 0; i < KILLS; i++) {
      const c = fresh(7);
      await saveSnapshot(c.s, machine(7), { diskFile: c.d, diskMode: 'inplace', stamp });
      await child(c.dir, ['loader', c.dir], crypto.randomInt(120));
      const s: any = openSnapshot(c.s, { stamp, diskFile: c.d });
      if (s.refused) gone++;
      else { again++; assert.equal(diskId(c.d), 7); assert.ok(!fs.existsSync(path.join(c.dir, 'ran'))); }
    }
    console.log(`  still resumable ${again}, used ${gone}`);
  });
  test('network: a RST for each connection', () => {
    const sent = [], net = { tcp: new Map([['a', { ip: 1, port: 80, gport: 5000, sndNxt: 11, rcvNxt: 22 }]]), sendTcp: (...a) => sent.push(a) };
    const f = JSON.parse(JSON.stringify(flowsOf(net)));
    assert.equal(resetFlows(net, f), 1);
    assert.deepEqual(sent[0].slice(1), [20, 11, 0, null, 0]); assert.equal(sent[0][0].rcvNxt, 22);
    assert.deepEqual(flowsOf(null), []);
  });
  test('a resume waits until the generators of the guest\'s processes will reseed', () => {
    assert.equal(resumeWaitMs(0n, 1_000_000_000n), 4500); assert.equal(resumeWaitMs(0n, 9_000_000_000n), 0);
    assert.ok(resumeWaitMs(9_000_000_000n, 0n) > 5000);   // the clock went back: waits (run.mjs refuses)
  });
}
