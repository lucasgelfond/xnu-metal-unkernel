import fs from 'node:fs'; import { createRequire } from 'node:module';
const req = createRequire(process.env.PW_MODULES ?? new URL('../browser/node_modules/', import.meta.url));
const { chromium } = req('playwright-core');
const D = new URL('.', import.meta.url).pathname;
const exe = process.env.HOME + '/Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const args = (process.env.CHROME_ARGS || '').split(' ').filter(Boolean);
const b = await chromium.launch({ executablePath: exe, args });
const page = await b.newPage();
await page.goto('about:blank');
const rd = (f) => [...fs.readFileSync(D + f)];
const src = fs.readFileSync(D + 'ssbench.ts', 'utf8');
const script = process.env.SCRIPT;
let out;
if (script) { out = await page.evaluate(new Function('return (' + fs.readFileSync(D + script, 'utf8') + ')')(), Object.fromEntries(['fib','fibA','trap'].map((k) => [k, rd({fib:'fib.wasm',fibA:'fib_async.wasm',trap:'trap.wasm'}[k])]))); }
else {
  out = await page.evaluate(async ([src, B]) => { const m: { exports: any } = { exports: {} }; new Function('module', src + '\nreturn module.exports;')(m); return await m.exports(B, { N: 20000 }); }, [src, { fib: rd('fib.wasm'), fibA: rd('fib_async.wasm'), trap: rd('trap.wasm') }]);
}
console.log(await b.version(), args.join(' '), JSON.stringify(out));
await b.close();
