// The display from the host GPU under Node: boots a staged image single-user
// (gpu/metal2webgpu/tools/stage-host-backend.sh IMG work/bin/metalscanout),
// runs metalscanout (Metal into IOSurfaces, swapped onto the display) with
// XNU_GPU=1 XNU_FB=*.png, and checks the PNG (read back from the host GPU's
// texture, not the guest's memory) at the points the probe names.
//   node tests/gpu/scanout.test.ts KERNEL.wasm IMG [half]      (half: RGhA half-float surfaces)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const [kernel, img, half = ''] = process.argv.slice(2);
if (!kernel || !img) { console.error('usage: scanout.test.ts KERNEL.wasm IMG'); process.exit(2); }
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xnu-scanout-'));
const png = path.join(dir, 'display.png'), input = path.join(dir, 'in.txt');
fs.writeFileSync(input, `/usr/local/bin/metalscanout 30 ${half}\n`);
let out = '';
try {
  out = execFileSync(process.execPath, [path.join(ROOT, 'tools/xnu-node/run.ts'), kernel, '--boot', '--disk', img, '--input', input], {
    env: { ...process.env, XNU_GPU: '1', XNU_FB: png, XNU_FB_MS: '200', XNU_DISK_RO: '1', XNU_DRAM_MIB: '2048', XNU_TIMEOUT: '600',
      XNU_BOOTARGS: '-s' }, encoding: 'latin1', maxBuffer: 1 << 28 });
} catch (e) { out = String(e.stdout ?? ''); }

// a PNG of ours (tools/xnu-node/run.ts: 8-bit RGB, filter 0)
function pixels(file) {
  const d = fs.readFileSync(file); let p = 8, w = 0, h = 0; const idat = [];
  while (p < d.length) {
    const n = d.readUInt32BE(p), t = d.toString('latin1', p + 4, p + 8), c = d.subarray(p + 8, p + 8 + n); p += 12 + n;
    if (t === 'IHDR') { w = c.readUInt32BE(0); h = c.readUInt32BE(4); }
    if (t === 'IDAT') idat.push(c);
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  return { w, h, at: (x, y) => raw.subarray(y * (w * 3 + 1) + 1 + x * 3, y * (w * 3 + 1) + 4 + x * 3).toString('hex') };
}
let fails = 0;
const check = (name, ok, info = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${info ? ': ' + info : ''}`); if (!ok) fails++; };
for (const l of out.split(/\r?\n/)) if (/^(metalscanout|\[gpu\] display|xnu-wasm: display: first|\[run\.mjs\] (gpu|display))/.test(l)) console.log(l);
check('display from the host GPU', out.includes('from the host GPU)'));
check('frame 0 in the surface memory', out.includes('frame 0 in memory: ff204080 ffff8000'));
const want = [...out.matchAll(/metalscanout: expect (\d+) (\d+) ([0-9a-f]{6})/g)].map((m) => [+m[1], +m[2], m[3]]);
check('cpu read after the GPU', out.includes('cpu read after the GPU: ffff8000'));
check('fences: GPU signal, swap wait and signal', /fences: port 0x[0-9a-f]+, Metal event yes, gpu signal ok \(value 5\), swap set 0 0, shown ok \(value 7\)/.test(out));
check('shared event listener called', out.includes('metalscanout: listener: called (value 7)'));
check('unimplemented Metal selector is a no-op', out.includes('metalscanout: unimplemented selector survived'));
check('GPU families: Mac2/Common3, no Apple ones', out.includes('metalscanout: families Apple1 0 Apple4 0 Mac2 1 Common3 1'));
check('probe done', out.includes('metalscanout: done') && want.length === 6);
if (fs.existsSync(png)) {
  const P = pixels(png);
  for (const [x, y, rgb] of want) check(`PNG (${x},${y})`, P.at(x, y) === rgb, `${P.at(x, y)} want ${rgb}`);
} else check('PNG written', false);
fs.rmSync(dir, { recursive: true, force: true });
process.exit(fails ? 1 : 0);
