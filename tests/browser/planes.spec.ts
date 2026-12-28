// web/planes.ts: the display's planes as elements over the screen canvas, without a boot. The browser's picture (a screenshot)
// is compared with host/planes.ts compose(); then the pointer: the cursor's plane follows the page's at once, the guest's
// place counts when it agrees or settleMs later. The composition's own tests: tests/gpu/planes.test.ts.
import { test, expect, chromium } from '@playwright/test';
declare const window: any;

test('planes in the page', async ({ baseURL }) => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ baseURL, viewport: { width: 700, height: 500 } });
    await page.goto('./compat.html');   // any page of the origin
    await page.evaluate(async () => {
      const { domPlanes } = await import('/planes.ts' as string);
      const { Planes, straight, PLANE_BYTES } = await import('/host/planes.ts' as string);
      const W = 320, H = 200;
      document.body.innerHTML = '<div style="position:absolute;left:20px;top:30px;width:320px;background:#000"><canvas id="screen" style="display:block;width:100%"></canvas></div>';
      document.body.style.margin = 0 as any;
      const screen = document.getElementById('screen') as HTMLCanvasElement;
      screen.width = W; screen.height = H;
      let rnd = 7;
      const rand = (n) => { rnd = (Math.imul(rnd, 1103515245) + 12345) >>> 0; return (rnd >>> 8) % n; };
      const bg = Uint8Array.from({ length: W * H * 4 }, (_, i) => { const x = (i >> 2) % W, y = (i >> 2) / W | 0; return [x & 255, y, (x ^ y) & 255, 255][i & 3]; });   // BGRA
      const rgba = new Uint8ClampedArray(bg.length);
      for (let i = 0; i < bg.length; i += 4) rgba.set([bg[i + 2], bg[i + 1], bg[i], 255], i);
      screen.getContext('2d').putImageData(new ImageData(rgba, W, H), 0, 0);
      const dom = domPlanes(screen, { settleMs: 300 });
      dom.attach(screen);
      // the Worker's side: one state, one message a change (web/worker.ts)
      const planes = new Planes({ onChange: (p, changed) => dom.message({ layer: p.layer, visible: p.visible, src: p.src, dst: p.dst, hot: p.hot, display: p.display, surface: p.surface, seed: p.seed,
        image: changed ? { width: p.image.width, height: p.image.height, rgba: straight(p.image.rgba).buffer } : null }) });
      let seed = 0;
      window.surface = (n) => { const px = new Uint8Array(n * n * 4); for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) { const a = [0, 255, 128, 60][((x >> 2) + (y >> 2)) & 3]; px.set([rand(a + 1), rand(a + 1), rand(a + 1), a], (y * n + x) * 4); } return { n, px, seed: ++seed }; };
      window.swap = (layer, s, src, dst, hot = null) => {
        const b = new ArrayBuffer(PLANE_BYTES), v = new DataView(b);
        [layer, s ? (hot ? 3 : 1) : 0, s ? layer + 10 : 0, s?.seed ?? 0, s?.n ?? 0, s?.n ?? 0, (s?.n ?? 0) * 4, 0x42475241, ...(src ?? [0, 0, 0, 0]), ...(dst ?? [0, 0, 0, 0]), ...(hot ?? [0, 0]), W, H].forEach((x, i) => v.setInt32(i * 4, x, true));
        planes.set(() => new Uint8Array(b), () => s.px);
      };
      window.want = () => [...planes.compose(bg.slice(), W, H)];
      window.dom = dom; window.screenEl = screen;
    });
    // the display's pixels of a screenshot, BGRA
    const shot = async () => {
      const png = (await page.screenshot({ clip: { x: 20, y: 30, width: 320, height: 200 } })).toString('base64');
      return page.evaluate(async (png) => {
        const im = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob()), c = new OffscreenCanvas(320, 200).getContext('2d');
        c.drawImage(im, 0, 0);
        const d = c.getImageData(0, 0, 320, 200).data, w = window.want();
        let worst = 0, over = 0;
        for (let i = 0; i < d.length; i += 4) for (let k = 0; k < 3; k++) { const e = Math.abs(d[i + k] - w[i + 2 - k]); worst = Math.max(worst, e); if (e > 3) over++; }
        return { worst, over };
      }, png);
    };
    const step = (f: () => any): Promise<any> => page.evaluate(f);
    await step(() => { window.s = window.surface(32); window.swap(1, window.s, [0, 0, 32, 32], [40, 50, 32, 32]); });
    expect((await shot()).worst).toBeLessThanOrEqual(3);
    await step(() => window.swap(1, window.s, [0, 0, 32, 32], [131, 77, 32, 32]));   // a move
    expect((await shot()).worst).toBeLessThanOrEqual(3);
    await step(() => window.swap(1, window.s, [9, 4, 23, 28], [0, 0, 23, 28]));   // cut by the display's corner
    expect((await shot()).worst).toBeLessThanOrEqual(3);
    await step(() => window.swap(1, window.s, [0, 0, 12, 32], [308, 100, 12, 32]));   // and the right edge
    expect((await shot()).worst).toBeLessThanOrEqual(3);
    await step(() => window.swap(1, window.s, [8, 8, 16, 12], [100, 60, 16, 12]));   // a part of the surface inside the display
    expect((await shot()).worst).toBeLessThanOrEqual(3);
    await step(() => { window.t = window.surface(32); window.swap(2, window.t, [0, 0, 32, 32], [108, 66, 32, 32]); });   // another plane over it
    expect((await shot()).worst).toBeLessThanOrEqual(3);
    await step(() => { window.swap(2, null); window.swap(1, null); });
    expect((await shot()).worst).toBe(0);
    // scaled: the browser's filter is its own; a plain picture away from the edges
    await step(() => { const u = { n: 16, px: new Uint8Array(16 * 16 * 4).map((_, i) => [30, 60, 90, 128][i & 3]), seed: 99 }; window.swap(1, u, [0, 0, 16, 16], [60, 40, 48, 64]); });
    const r = await shot();
    expect(r.over).toBeLessThanOrEqual(3 * 2 * (48 + 64) * 2);
    await step(() => window.swap(1, null));

    // the pointer
    const at = () => step(() => { const s = window.dom.state()[0]; return { at: s.at, guest: s.guest, css: window.screenEl.style.cursor, ...window.dom.stats }; });
    await step(() => { window.c = window.surface(32); window.swap(1, window.c, [0, 0, 32, 32], [96, 95, 32, 32], [4, 5]); });   // the cursor at 100, 100
    expect((await at()).at).toEqual([96, 95]);
    expect((await at()).css).toBe('none');
    await step(() => window.dom.pointer(150, 120));   // at once, before the guest
    expect((await at()).at).toEqual([146, 115]);
    await step(() => window.swap(1, window.c, [0, 0, 32, 32], [110, 100, 32, 32], [4, 5]));   // the guest is behind
    expect((await at()).at).toEqual([146, 115]);
    expect((await at()).guest).toEqual([110, 100]);
    await step(() => window.swap(1, window.c, [0, 0, 32, 32], [146, 115, 32, 32], [4, 5]));   // it agrees
    expect((await at()).at).toEqual([146, 115]);
    await step(() => { window.dom.pointer(200, 150); window.swap(1, window.c, [0, 0, 32, 32], [10, 10, 32, 32], [4, 5]); });   // it holds the pointer elsewhere
    expect((await at()).at).toEqual([196, 145]);
    await page.waitForTimeout(400);
    expect((await at()).at).toEqual([10, 10]);
    await step(() => window.swap(1, window.c, [4, 0, 28, 32], [0, 10, 28, 32], [4, 5]));   // at the left edge: the image starts 4 pixels outside
    expect((await at()).at).toEqual([-4, 10]);
    await step(() => window.swap(1, null));
    expect((await at()).css).toBe('');
    // the canvas scaled by the page: the planes with it
    const box = await step(() => { window.swap(1, window.c, [0, 0, 32, 32], [64, 40, 32, 32], [4, 5]); document.querySelector('#screen').parentElement.style.width = '640px';
      return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => { const b = document.querySelector('#planes canvas').getBoundingClientRect(); r([b.left, b.top, b.width, b.height]); }))); });
    expect(box.map(Math.round)).toEqual([20 + 128, 30 + 80, 64, 64]);
  } finally { await browser.close(); }
});
