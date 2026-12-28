// The kernel under Safari's own JavaScript engine, without a browser: the
// system's jsc shell (this Mac's Safari 26.6 engine, which has no wasm
// memory64, so only the 32-bit-memory build runs: tools/xnu-link/lower32.sh).
// A RAM-disk guest as init (no disk: the shell reads whole files only).
//   J=/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc
//   $J -m tools/xnu-jsc/run.ts -- work/bi-any/xnu32.wasm work/bi-any/kwemu32.wasm tests/darwin/mac-built/hello_static [XNU_JIT=0 ...]
// jsc has no TextDecoder/TextEncoder/MessageChannel: minimal ones below.
export {};
declare function readFile(path: string, mode?: string): ArrayBuffer;
declare function print(s: string): void;
(globalThis as any).TextDecoder ??= class {
  decode(u8 = new Uint8Array()) {
    let s = '';
    for (let i = 0; i < u8.length;) {
      let c = u8[i++];
      if (c >= 0xf0) c = ((c & 7) << 18) | ((u8[i++] & 63) << 12) | ((u8[i++] & 63) << 6) | (u8[i++] & 63);
      else if (c >= 0xe0) c = ((c & 15) << 12) | ((u8[i++] & 63) << 6) | (u8[i++] & 63);
      else if (c >= 0xc0) c = ((c & 31) << 6) | (u8[i++] & 63);
      s += String.fromCodePoint(c);
    }
    return s;
  }
};
(globalThis as any).TextEncoder ??= class {
  encode(s) {
    const out = [];
    for (const ch of s) {
      const c = ch.codePointAt(0);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return new Uint8Array(out);
  }
};
// and no MessageChannel (host/kernel.ts's macrotask): one over setTimeout
(globalThis as any).MessageChannel ??= class {
  port1: any;
  port2: any;
  constructor() { this.port1 = { onmessage: null }; this.port2 = { postMessage: (d) => setTimeout(() => this.port1.onmessage?.({ data: d }), 0) }; }
};
const { createKernel } = await import('../../host/kernel.ts');
const [kernelPath, kwemuPath, ramdiskPath, ...kv] = globalThis.arguments;
const env = { XNU_JIT: '0', XNU_TIMEOUT: '60', ...Object.fromEntries(kv.map((a) => a.split('='))) };
const bytes = (p) => new Uint8Array(readFile(p, 'binary'));
let out = '';
const t0 = performance.now();
const k = await createKernel({
  kernel: bytes(kernelPath), kwemu: bytes(kwemuPath), ramdisk: bytes(ramdiskPath), env,
  print: (s) => { out += s; let i; while ((i = out.indexOf('\n')) >= 0) { print(out.slice(0, i)); out = out.slice(i + 1); } },
});
k.selfTest();
const r = await k.boot();
print(`[jsc] boot -> ${r} in ${((performance.now() - t0) / 1000).toFixed(2)} s, wasm memory ${k.memory.buffer.byteLength >> 20} MiB, kernel VA top ${k.kvaTopMiB} MiB`);
