import fs from 'node:fs'; import { createRequire } from 'node:module';
const req = createRequire(process.env.PW_MODULES ?? new URL('../browser/node_modules/', import.meta.url));
const pw = req('playwright-core');
const bytes = [...fs.readFileSync('fib.wasm')], fx = [...fs.readFileSync('fx.wasm')];
const H = process.env.HOME + '/Library/Caches/ms-playwright/';
for (const [name, exe2] of [['firefox', H + 'firefox-1572/firefox/Nightly.app/Contents/MacOS/firefox'], ['webkit', H + 'webkit-2388/pw_run.sh']]) {
  try {
    const b = await pw[name].launch({ executablePath: exe2 }); const page = await b.newPage(); await page.goto('about:blank');
    const r = await page.evaluate(async ([bytes, fx]) => { const WA: any = WebAssembly; const o: Record<string, any> = { Suspending: typeof WA.Suspending, promising: typeof WA.promising, ua: navigator.userAgent.slice(-40) };
      try { o.memory64 = WebAssembly.validate(new Uint8Array(bytes)); } catch (e) { o.memory64 = String(e); }
      try { o.wasmfx = WebAssembly.validate(new Uint8Array(fx)); } catch (e) { o.wasmfx = String(e); }
      try { const imp = { env: { yield: new WA.Suspending(async (x) => x) } }; const { instance } = await WebAssembly.instantiate(new Uint8Array(bytes), imp); o.jspi_m64_run = String(await WA.promising(instance.exports.run)(1n, 3, 2)); } catch (e) { o.jspi_m64_run = String(e).slice(0, 80); }
      return o; }, [bytes, fx]);
    console.log(name, await b.version(), JSON.stringify(r)); await b.close();
  } catch (e) { console.log(name, 'ERR', String(e).slice(0, 200)); }
}
