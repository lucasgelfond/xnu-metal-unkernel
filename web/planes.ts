// The display's planes above the scanout (host/planes.ts) as elements over the screen canvas, one each: the browser's
// compositor puts them there, as a display's hardware does, so a move is one style change and neither the guest nor the
// host GPU draws anything. Pixels outside the display are clipped by the box.
//
// The cursor's plane (the one whose image has a hot spot) also follows the page's pointer at once: the guest hears of the same
// moves and swaps the plane to the same place when it gets to it. Its place counts again when it agrees, or settleMs after
// the last move (a guest that keeps the pointer elsewhere). While that plane is shown, the browser's own pointer is not.
export function domPlanes(screen, { settleMs = 1000, now = () => performance.now() } = {}) {
  const box = document.createElement('div');
  box.id = 'planes';
  box.style.cssText = 'position:absolute;overflow:hidden;pointer-events:none';
  const els = new Map();   // layer -> { el, m (the last message), at (the image's origin on the display, as shown) }
  const stats = { messages: 0, images: 0, moves: 0, offs: 0, predicted: 0, settled: 0 };
  let ptr = null, timer = null;

  const place = () => {
    box.style.left = `${screen.offsetLeft}px`; box.style.top = `${screen.offsetTop}px`;
    box.style.width = `${screen.offsetWidth}px`; box.style.height = `${screen.offsetHeight}px`;
  };
  const observer = new ResizeObserver(place);
  observer.observe(screen);

  const scale = (m): [number, number] => [m.dst[2] / m.src[2], m.dst[3] / m.src[3]];
  const origin = (m): [number, number] => { const [sx, sy] = scale(m); return [m.dst[0] - m.src[0] * sx, m.dst[1] - m.src[1] * sy]; };
  const hotAt = (m): [number, number] => { const [sx, sy] = scale(m); return [m.hot[0] * sx, m.hot[1] * sy]; };
  function move(p, [x, y]) {
    const [sx, sy] = scale(p.m);
    p.at = [x, y];
    p.el.style.transform = `translate(${x / (p.el.width * sx) * 100}%, ${y / (p.el.height * sy) * 100}%)`;
  }
  // where the cursor is shown: the page's pointer if it moved just now, else (or if they agree) the guest's place
  function cursor(p) {
    const g = origin(p.m), h = hotAt(p.m);
    if (ptr) {
      const left = ptr.t + settleMs - now(), d = Math.max(Math.abs(g[0] + h[0] - ptr.x), Math.abs(g[1] + h[1] - ptr.y));
      if (left > 0 && d > 1) {
        stats.predicted++;
        move(p, [ptr.x - h[0], ptr.y - h[1]]);
        timer ??= setTimeout(() => { timer = null; stats.settled++; if (p.m.visible) cursor(p); }, left + 1);
        return;
      }
    }
    move(p, g);
  }
  return {
    box, stats,
    // above `below` (the canvas the scanout is on)
    attach(below) { below.after(box); place(); },
    reset() { for (const p of els.values()) p.el.remove(); els.clear(); screen.style.cursor = ''; clearTimeout(timer); timer = null; ptr = null; },
    // the Worker's message { layer, visible, src, dst, hot, display, image }
    message(m) {
      stats.messages++;
      let p = els.get(m.layer);
      if (!p) {
        if (!m.visible || !m.image) return;
        const el = document.createElement('canvas');
        el.style.cssText = 'position:absolute;left:0;top:0;transform-origin:0 0;will-change:transform';
        el.dataset.layer = m.layer;
        p = { el, m, at: null };
        els.set(m.layer, p);
        for (const x of [...els.keys()].sort()) box.append(els.get(x).el);   // the lowest layer first
      }
      p.m = m;
      if (m.hot || !m.visible) screen.style.cursor = m.visible ? 'none' : '';
      p.el.hidden = !m.visible; p.el.style.display = m.visible ? '' : 'none';
      if (!m.visible) { stats.offs++; return; }
      if (m.image) {
        stats.images++;
        const { width, height, rgba } = m.image;
        if (p.el.width !== width || p.el.height !== height) { p.el.width = width; p.el.height = height; }
        p.el.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
      } else stats.moves++;
      const [sx, sy] = scale(m), w = p.el.width, h = p.el.height;
      p.el.style.width = `${w * sx / m.display[0] * 100}%`; p.el.style.height = `${h * sy / m.display[1] * 100}%`;
      const [x, y, cw, ch] = m.src;   // a part of the surface; a cursor's is only cut by the display's edges, where the box cuts it
      p.el.style.clipPath = m.hot || (cw === w && ch === h) ? '' : `inset(${y / h * 100}% ${(w - x - cw) / w * 100}% ${(h - y - ch) / h * 100}% ${x / w * 100}%)`;
      if (m.hot) cursor(p); else move(p, origin(m));
    },
    // the page's pointer, in display pixels
    pointer(x, y) {
      ptr = { x, y, t: now() };
      clearTimeout(timer); timer = null;
      for (const p of els.values()) if (p.m.visible && p.m.hot) cursor(p);
    },
    state: () => [...els.values()].map((p) => ({ layer: p.m.layer, visible: p.m.visible, at: p.at, guest: p.m.visible ? origin(p.m) : null, dst: p.m.dst, hot: p.m.hot, surface: p.m.surface, seed: p.m.seed })),
  };
}
