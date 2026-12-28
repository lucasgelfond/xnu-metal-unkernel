import { readFile } from 'node:fs/promises';
const sleep = new (WebAssembly as any).Suspending(async x => { await new Promise(r => setTimeout(r, 10)); return x * 2; });
const { instance } = await WebAssembly.instantiate(await readFile(new URL('t.wasm', import.meta.url)), { env: { sleep } });
const run = (WebAssembly as any).promising(instance.exports.run);
console.log(await run(3));
