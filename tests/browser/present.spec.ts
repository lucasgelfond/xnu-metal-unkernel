// host/gpu.ts present() on a WebGPU canvas, without a boot: textures written and copied back as the guest's Metal
// does, swapped by surface format; the canvas's own pixels are compared with the kernel's copy rule
// (port/iokit-wasm/wasm_scanout.h) for every half float. The Node twin: tests/gpu/present-format.test.ts.
import { test, expect, chromium } from '@playwright/test';

test('half-float and 8-bit surfaces on the canvas', async ({ baseURL }) => {
  const browser = await chromium.launch({ args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=metal', '--enable-gpu'] });
  try {
    const page = await browser.newPage({ baseURL });
    await page.goto('./compat.html');   // any page of the origin
    const r = await page.evaluate(async () => {
      const { createGpu } = await import('/host/gpu.ts' as string);
      if (!await navigator.gpu?.requestAdapter()) return { none: true };
      const mem = new ArrayBuffer(16 << 20), dv = new DataView(mem), u8 = new Uint8Array(mem), A = 1 << 20, logs = [];
      dv.setUint32(A, 0x4757324d, true); dv.setUint32(A + 4, 1, true);
      const canvas = new OffscreenCanvas(16, 16), n = 256, SRC = 2 << 20, DST = 4 << 20, CMD = 8 << 20;
      const g = await createGpu({ gpu: navigator.gpu, memory: () => mem, canvas, log: (s) => logs.push(s) });
      g.submit(0n, BigInt(mem.byteLength), 0n, 1n);   // all of memory is the test's, as a surface is (host/gpu.ts memoryRange)
      let seq = 0n, id = 0, dst = DST;
      const cmd = async (op, ...f) => {
        dv.setUint32(CMD, op, true); dv.setUint32(CMD + 4, 8 + f.length * 8, true); f.forEach((x, i) => dv.setBigUint64(CMD + 8 + i * 8, BigInt(x), true));
        g.submit(BigInt(CMD), BigInt(8 + f.length * 8), BigInt(A), ++seq); await g.idle();
      };
      // in one task: present, then read the canvas back before the browser takes the frame
      const show = async (fmt, mtl, bpp, px) => {
        const t = ++id, bpr = n * bpp; dst += 1 << 20;
        u8.set(new Uint8Array(px.buffer), SRC);
        await cmd(3, t, 2, mtl, n, n, 1, 1, 1, 1, 5, 0, 0); await cmd(6, t, 0, 0, 0, n, n, 1, 0, 0, bpr, 0, SRC); await cmd(7, t, 0, 0, 0, n, n, 1, 0, 0, bpr, 0, dst);
        const ok = g.present(dst, n, n, bpr, fmt);
        const c2 = new OffscreenCanvas(n, n).getContext('2d', { willReadFrequently: true }); c2.drawImage(canvas, 0, 0);
        return { ok, d: c2.getImageData(0, 0, n, n).data };
      };
      const half = (b) => { const e = (b >> 10) & 31, m = b & 1023, v = e === 31 ? (m ? NaN : Infinity) : e ? (1 + m / 1024) * 2 ** (e - 15) : m * 2 ** -24; return b & 0x8000 ? -v : v; };
      const byte = (f) => (f > 0 ? Math.min(255, Math.floor(f * 255 + 0.5)) : 0), bad = [];
      for (const ch of [0, 1, 2]) {
        const px = new Uint16Array(n * n * 4); for (let i = 0; i < 65536; i++) { px[i * 4 + ch] = i; px[i * 4 + 3] = 0x3800; }
        const { ok, d } = await show(0x52476841, 115, 8, px); if (!ok) bad.push('not presented');
        for (let i = 0; i < 65536 && bad.length < 5; i++) { const w = [0, 0, 0, 255]; w[ch] = byte(half(i)); if (w.some((v, k) => v !== d[i * 4 + k])) bad.push(`channel ${ch} half 0x${i.toString(16)}: ${[...d.slice(i * 4, i * 4 + 4)]} want ${w}`); }
      }
      const px = Uint8Array.from({ length: n * n * 4 }, (_, i) => (i & 3) === 3 ? 255 : (i * 7) & 255), { ok, d } = await show(0x42475241, 80, 4, px);
      if (!ok) bad.push('BGRA not presented');
      for (let i = 0; i < 65536 && bad.length < 5; i++) if (d[i * 4] !== px[i * 4 + 2] || d[i * 4 + 1] !== px[i * 4 + 1] || d[i * 4 + 2] !== px[i * 4]) bad.push(`BGRA pixel ${i}`);
      return { bad, logs: logs.filter((l) => /error/i.test(l)), adapter: logs[0] };
    });
    test.skip(!!r.none, 'no WebGPU adapter');
    console.log(r.adapter);
    expect(r.logs).toEqual([]);
    expect(r.bad).toEqual([]);
  } finally { await browser.close(); }
});
