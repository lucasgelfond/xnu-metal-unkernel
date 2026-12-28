// Frames per second of the display, from what host/gpu.ts presents. Counted apart, because they differ:
//   presents     every swap the guest made of a surface the GPU shows
//   drawn        those whose texture was drawn into since it was last shown (a swap of the same picture is not a frame)
//   overwritten  drawn ones the page could not show: a later one came before the browser took the canvas's picture
// fps is drawn minus overwritten in the last second; an idle screen is 0 fps. The time is the submit's, not the light's.
export class FrameRate {
  now: () => number;
  t: number[];
  presents: number;
  drawn: number;
  overwritten: number;
  first: number | null;
  constructor(now = () => performance.now()) { this.now = now; this.t = []; this.presents = 0; this.drawn = 0; this.overwritten = 0; this.first = null; }
  // fresh: drawn into since last shown; same: into the canvas picture the last frame went into
  present(fresh, same = false) {
    this.presents++;
    if (!fresh) return;
    this.drawn++;
    const t = this.now();
    this.first ??= t;
    if (same && this.t.length) { this.overwritten++; this.t[this.t.length - 1] = t; } else this.t.push(t);
    while (this.t.length && this.t[0] < t - 10_000) this.t.shift();
  }
  read() {
    const now = this.now(), since = (ms) => this.t.filter((t) => t > now - ms);
    const a = since(1000), b = since(10_000);
    let gap = 0;
    for (let i = 1; i < b.length; i++) gap = Math.max(gap, b[i] - b[i - 1]);
    return { fps: a.length, fps10: Math.round(b.length) / 10, longestGapMs: Math.round(gap), presents: this.presents, drawn: this.drawn, overwritten: this.overwritten,
      lastMs: this.t.length ? Math.round(now - this.t.at(-1)) : null };
  }
}
