// The capability table (M2W_CAPS, gpu/metal2webgpu/guest/m2w_proto.h) against both of its sides:
//  - the translator and the host: what the device says yes to translates and draws, what it says no to is either refused or
//    marked as not offered (so that a lowering that lands here must be offered, or say why not)
//  - the plugin as built: its MTLDevice answers the table, and yes to nothing else (needs work/xnulinux and a macOS SDK)
//   node --test tests/gpu/caps.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { host, metallib, root, str, u64, done } from './harness.ts';

const src = fs.readFileSync(path.join(root, 'gpu/metal2webgpu/guest/m2w_proto.h'), 'utf8');
const CAPS = [...src.slice(src.indexOf('#define M2W_CAPS')).matchAll(/^\s*C\((\w+), (\d+), "([^"]*)"\)/gm)].map(([, sel, v, p]) => ({ sel, value: +v, probes: p.split(' ').filter(Boolean) }));
const metal = path.join(root, 'tests/gpu/caps.metal'), text = fs.readFileSync(metal, 'utf8'), lib = metallib(metal);
const kinds = new Map([...text.matchAll(/^(kernel|fragment|vertex) \w+ (\w+)\(/gm)].map(([, k, n]) => [n, k]));
const refusals = new Map();
async function refused(f) {   // null: translated, made a pipeline and ran
  const kind = kinds.get(f); assert.ok(kind, `no function ${f} in caps.metal`);
  const H = await host(), P = H.process(), { run } = P, b = H.alloc(65536); H.u8.fill(0, b, b + 65536);
  await run([9, 1, H.put(lib), lib.length, H.alloc(65536), 65536], [10, 2, 1, str('vs'), 0], [10, 3, 1, str('fs'), 0], [10, 4, 1, str(f), 0], [1, 20, 65536, b], [8, 7, 1, 1, 0, 0, 0, 0, 1, 0, u64(0), u64(0x447a0000), 1],
    [3, 5, 2, 70, 16, 16, 1, 1, 1, 1, 5, 0, 0], [3, 8, 2, f === 'rwR32u' ? 53 : 55, 16, 16, 1, 1, 1, 1, 3, 0, 0], [3, 9, 6, 70, 16, 16, 1, 1, 1, 2, 1, 0, 0], [3, 10, 2, 70, 16, 16, 1, 1, 1, 1, 1, 0, 0]);
  assert.deepEqual(P.problems(), [], 'the objects');
  if (kind === 'kernel') await run([11, 6, 4], [40], [41, 6], ...Array.from({ length: 31 }, (_, i) => [22, 2, i, 20, i * 1024]), [24, 2, 0, 8], ...(f === 'nonUniform' ? [[42, 10, 1, 1, 4, 1, 1]] : [[42, 8, 1, 1, 4, 1, 1]]), [44]);
  else await run(P.pipeline(6, kind === 'vertex' ? 4 : 2, kind === 'vertex' ? 3 : 4, 70), P.begin(5), [21, 6], [22, 1, 0, 20, 0], [22, 1, 1, 20, 1024], [24, 1, 0, { cubeArray: 9, rog: 8 }[f] ?? 10], [25, 1, 0, 7], [28, 3, 0, 3, 1, 0], [30]);
  const said = P.problems().filter((x) => !/refused with constants/.test(x));
  return said.length ? said[0].slice(0, 220) : null;
}
test('the table names functions and answers once each', () => {
  assert.ok(CAPS.length > 40); assert.equal(new Set(CAPS.map((c) => c.sel)).size, CAPS.length);
  for (const c of CAPS) for (const p of c.probes) assert.ok(kinds.has(p.replace('~', '')), `${c.sel}: ${p}`);
});
test('answered == translatable', async () => {
  const wrong = [];
  for (const c of CAPS) for (const p of c.probes) {
    const f = p.replace('~', ''), kept = p.startsWith('~');
    if (!refusals.has(f)) refusals.set(f, await refused(f));
    const why = refusals.get(f), ok = why === null;
    if (c.value && !ok) wrong.push(`${c.sel} is answered ${c.value}, but ${f}: ${why}`);
    if (!c.value && ok && !kept) wrong.push(`${c.sel} is answered 0, but ${f} translates: offer it, or mark it ~`);
    if (kept && !ok && !(f === 'quadSum' && /simd-quad/.test(why))) wrong.push(`${c.sel}: ${f} is marked as translating: ${why}`);
  }
  assert.deepEqual(wrong, []);
});
test('what the API gives every device and this one lacks is as documented', async () => {
  // no answer can say no to these: the families and Metal's fixed limits imply them. A probe that begins to translate leaves this list
  const LACKS = { atomic64: '64-bit atomics (Apple8 and later, not offered)', buffers31: 'more storage buffers than the host gives a stage', clipDistance: 'the host feature clip-distances', primitiveId: '[[primitive_id]]' };
  for (const [f, what] of Object.entries(LACKS)) assert.ok(await refused(f), `${f} (${what}) translates now`);
  const H = await host(), simd = H.g.device.features.has('subgroups');   // (WebGPU subgroups 32 wide: docs/shader-translation.md)
  for (const f of ['simdSum', 'quadSum']) assert.equal(await refused(f) === null, simd, f);
  for (const f of ['sampleId']) assert.equal(await refused(f), null, f);
});
const build = path.join(root, 'gpu/metal2webgpu/tools/build-bundle.sh'), plugin = path.join(root, 'work/xnulinux/.git');
test('the plugin answers the table, and yes to nothing else', { skip: fs.existsSync(plugin) && process.platform === 'darwin' ? false : 'no work/xnulinux here' }, () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'caps-')), q: any = { stdio: ['ignore', 'pipe', 'pipe'] };
  try {
    execFileSync('bash', [build, path.join(d, 'b')], q);
    const nat = path.join(root, 'tests/gpu/caps-native.m');
    execFileSync('clang', ['-O1', '-w', '-DINTERPOSE', '-dynamiclib', '-framework', 'IOKit', '-framework', 'CoreFoundation', '-x', 'c', '-o', path.join(d, 'i.dylib'), nat], q);
    execFileSync('clang', ['-fobjc-arc', '-w', '-framework', 'Foundation', '-framework', 'Metal', '-o', path.join(d, 'q'), nat], q);
    const out = execFileSync(path.join(d, 'q'), [path.join(d, 'b/XnuCpuMetal.bundle')], { ...q, env: { ...process.env, DYLD_INSERT_LIBRARIES: path.join(d, 'i.dylib') } }).toString();
    const got = new Map([...out.matchAll(/^(\w+) = (-?\d+)$/gm)].map(([, k, v]) => [k, +v])), table = new Map(CAPS.map((c) => [c.sel, c.value]));
    assert.match(out, /^class XcmBackendDevice$/m); assert.doesNotMatch(out, /raises/);
    for (const [k, v] of table) assert.equal(got.get(k) ?? 0, v, k);
    assert.deepEqual([...got.keys()].filter((k) => !table.has(k)), [], 'answered yes without a row in the table');
    const list = (w) => [...out.matchAll(new RegExp(`^${w} (\\d+)$`, 'gm'))].map((m) => +m[1]);
    assert.deepEqual(list('family'), [2001, 2002, 3001, 3002, 3003]);
    assert.deepEqual(list('featureSet'), [10000, 10001, 10003, 10004, 10005]);
    assert.deepEqual(list('samples'), [1]); assert.deepEqual(list('amplification'), [1]); assert.deepEqual(list('counters'), []); assert.deepEqual(list('rateMap'), []);
    assert.match(out, /^value sparseTileSizeInBytes 0$/m);
    // the objects of what is not offered: none, with an error where there is a place for one, and no handler left uncalled
    // a 17 MB plane through arenas of any size, and in place once its pages have been touched (m2w_guest.c staged, translate)
    for (const [env, want] of [[{ ARENA: '64' }, /copies \d+ direct 0/], [{ ARENA: '8' }, /copies \d+ direct 0/], [{ ARENA: '8', TRANSLATE: '1' }, /copies 2 direct 2/]] as [Record<string, string>, RegExp][]) {
      const r = spawnSync(path.join(d, 'q'), [path.join(d, 'b/XnuCpuMetal.bundle'), '24'], { encoding: 'utf8', env: { ...process.env, ...env, COPIES: '1', DYLD_INSERT_LIBRARIES: path.join(d, 'i.dylib') } });
      assert.match(r.stdout, /^plane 0 wrong$/m, JSON.stringify(env) + r.stderr.slice(-300)); assert.match(r.stderr.trim().split('\n').at(-1), want, JSON.stringify(env));
    }
    const grown = spawnSync(path.join(d, 'q'), [path.join(d, 'b/XnuCpuMetal.bundle'), '25'], { encoding: 'utf8', env: { ...process.env, ARENA: '8', GROW: '56', DYLD_INSERT_LIBRARIES: path.join(d, 'i.dylib') } });
    assert.match(grown.stdout, /^max 58720256; ok ok (ok|nil) ok nil$/m, grown.stderr.slice(-600));
    assert.ok((grown.stderr.match(/^grow/gm) ?? []).length >= 3 && (grown.stderr.match(/^release/gm) ?? []).length >= 2, grown.stderr);
    assert.doesNotMatch(grown.stderr, /still mapped/);
    const full = spawnSync(path.join(d, 'q'), [path.join(d, 'b/XnuCpuMetal.bundle'), '25'], { encoding: 'utf8', env: { ...process.env, ARENA: '8', DYLD_INSERT_LIBRARIES: path.join(d, 'i.dylib') } });
    assert.match(full.stdout, /^max 4194304; nil nil nil nil nil$/m);   // (a kernel without it)
    const ftable = execFileSync(path.join(d, 'q'), [path.join(d, 'b/XnuCpuMetal.bundle'), '23'], { ...q, env: { ...process.env, DYLD_INSERT_LIBRARIES: path.join(d, 'i.dylib') } }).toString().trim();
    assert.equal(ftable, 'table M2WFunctionTable has an id 16 a table conforms');
    const made = Array.from({ length: 23 }, (_, k) => execFileSync(path.join(d, 'q'), [path.join(d, 'b/XnuCpuMetal.bundle'), String(k)], { ...q, env: { ...process.env, DYLD_INSERT_LIBRARIES: path.join(d, 'i.dylib') } }).toString().trim());
    for (const m of made) assert.match(m, /^make newBinaryArchive\S+: object$|: (nil|error|handler error)$/);
    for (const m of made.filter((x) => /rror:: |Handler:: /.test(x) && !/BinaryArchive/.test(x))) assert.match(m, /error$/);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
done(test);
