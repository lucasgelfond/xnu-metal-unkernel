// Expand an Apple disk image (UDZO/UDRW .dmg) to a raw disk file (host/udif.ts).
//   node tools/xnu-node/udif-expand.ts IN.dmg OUT.img
import fs from 'node:fs';
import zlib from 'node:zlib';
import { udifExpand } from '../../host/udif.ts';
const [inp, out] = process.argv.slice(2);
const fd = fs.openSync(inp, 'r'), size = fs.fstatSync(fd).size;
const ofd = fs.openSync(out, 'w');
const t0 = performance.now();
const r = await udifExpand({
  size,
  read: async (pos, len) => { const b = Buffer.alloc(len); fs.readSync(fd, b, 0, len, pos); return b; },
}, (u8, pos) => fs.writeSync(ofd, u8, 0, u8.length, pos), {
  inflate: async (u8) => zlib.inflateSync(u8),
  progress: (d, n, b) => process.stdout.write(`\r${d}/${n} runs, ${(b / 2 ** 20).toFixed(0)} MiB`),
});
fs.ftruncateSync(ofd, r.bytes);
console.log(`\n${out}: ${(r.bytes / 2 ** 20).toFixed(0)} MiB raw in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
