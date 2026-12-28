// Makes ref/calc-42.json: the ink mask of Calculator's read-out ("7x6" over "42") from a real screenshot of the
// active window. node make-ref.ts [PNG]   (default: docs/checkpoint-2026-11-30/chrome-calculator-42.png)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng, findCalculator, inkMask, packMask } from './pix.ts';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const src = process.argv[2] ?? path.join(HERE, '../../docs/checkpoint-2026-11-30/chrome-calculator-42.png');
const im = decodePng(fs.readFileSync(src)), c = findCalculator(im);
if (!c) throw new Error('no active Calculator window in ' + src);
const [x, y, w, h] = c.display.map(Math.round);
fs.writeFileSync(path.join(HERE, 'ref/calc-42.json'), JSON.stringify({ w, h, from: path.basename(src), bits: packMask(inkMask(im, [x, y, w, h])) }) + '\n');
console.log('ref/calc-42.json', w, 'x', h);
