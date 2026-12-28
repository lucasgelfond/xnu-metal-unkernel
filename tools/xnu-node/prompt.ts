// The console's output since the last --input line, searched for a prompt (run.ts). Before: `tail = (tail + s).slice(-1 MiB)`
// and a regex over the whole tail at every poll: ~60 us a console write once the tail is full and ~3 ms a search. Same decision:
//  - "anywhere" prompts (no `$`, no lookaround): text already searched cannot match later, so only the last line of
//    it is kept (a line's prefix may hold no escape) and each search looks at what came since; a hit counts until reset()
//    or until 1 MiB of output has followed it (the old window);
//  - prompts anchored at the end of the output: only the last line can hold one, and only while nothing follows.
// A custom prompt with `^`, `$`, `\\n` or a lookaround is searched as before, over the last 1 MiB.
const WINDOW = 1 << 20;
export class PromptTail {
  custom: string;
  simple: boolean;
  any: RegExp;
  end: RegExp | null;
  rest: string;
  hist: string[];
  histLen: number;
  hit: number;
  total: number;
  dirty: boolean;
  cached: boolean;
  constructor(custom = '') {
    this.custom = custom;
    this.simple = !/[$^]|\\n|\(\?[=!<]/.test(custom);
    this.any = custom ? new RegExp(custom) : /(?:^|\n)[^\n\x1b]*I have no name!# |xnu-wasm# /;
    this.end = custom ? null : /(?:^|\n)[^\n\x1b]*[#$] $/;
    this.reset();
  }
  reset(text = '') { this.rest = text; this.hist = text ? [text] : []; this.histLen = text.length; this.hit = -1; this.total = text.length; this.dirty = true; }
  push(s) {
    this.dirty = true;
    this.total += s.length;
    this.hist.push(s); this.histLen += s.length;
    if (this.custom && !this.simple) return;
    this.rest += s;
    if (this.rest.length > 2 * WINDOW) this.rest = this.rest.slice(-WINDOW);   // a line without end
    if (this.hist.length > 4096 && this.histLen > WINDOW * 2) this.hist = [this.full()];
  }
  // everything since reset() (at most 1 MiB); flattens, so only for the rare reader of the text itself
  full() { const t = this.hist.join('').slice(-WINDOW); this.hist = [t]; this.histLen = t.length; return t; }
  has() {
    if (!this.dirty) return this.cached;
    this.dirty = false;
    return (this.cached = this.test());
  }
  test() {
    if (this.custom && !this.simple) return this.any.test(this.full());
    // hit: where the match starts, counted from reset() on; it is out of the window once 1 MiB has followed
    if (this.hit >= 0 && this.total - this.hit > WINDOW) this.hit = -1;
    if (this.hit < 0) {
      const base = this.total - this.rest.length;
      for (let m: { index: number; 0: string; length: number } | null = this.any.exec(this.rest); m; ) {   // the last match that is still inside the window, as a whole-tail search finds one
        const at = base + m.index + (m[0].length && m[0][0] === '\n' ? 1 : 0);
        if (this.total - at <= WINDOW) { this.hit = at; break; }
        const rest = this.rest.slice(m.index + m[0].length); const n = this.any.exec(rest);
        m = n ? { index: m.index + m[0].length + n.index, 0: n[0], length: 1 } : null;
      }
      if (this.hit < 0) { const i = this.rest.lastIndexOf('\n'); if (i > 0) this.rest = this.rest.slice(i); }
      else this.rest = '';
    }
    if (this.hit >= 0) return true;
    if (!this.end) return false;
    const i = this.rest.lastIndexOf('\n');
    return this.end.test(i < 0 ? this.rest : this.rest.slice(i));
  }
}
