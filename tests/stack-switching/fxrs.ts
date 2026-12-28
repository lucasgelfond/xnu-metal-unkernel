import fs from 'node:fs';
const b = fs.readFileSync('fxrs.wasm');
console.log(process.version, 'validate', WebAssembly.validate(b));
try { const { instance } = await WebAssembly.instantiate(b);
  for (const depth of [0, 16, 64, 256]) { const n = 100000; (instance.exports.run as any)(1000, depth, 2); let best = 1e9, c; for (let k = 0; k < 5; k++) { const t = performance.now(); c = (instance.exports.run as any)(n, depth, 2); best = Math.min(best, performance.now() - t); } console.log('depth', depth, 'switches', c, 'ns/switch', (best * 1e6 / c).toFixed(0)); }
} catch (e) { console.log('ERR', String(e).slice(0, 300)); }
