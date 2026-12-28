import fs from 'node:fs'; import { createRequire } from 'node:module';
const D = new URL('.', import.meta.url).pathname; const require = createRequire(import.meta.url);
const ssbench = require(D + 'ssbench.ts');
const rd = (f) => [...fs.readFileSync(D + f)];
const R = await ssbench({ fib: rd('fib.wasm'), fibA: rd('fib_async.wasm'), trap: rd('trap.wasm') }, { N: 20000, log: 0 });
console.log(process.version, process.execArgv.join(' '), JSON.stringify(R, null, 1));
