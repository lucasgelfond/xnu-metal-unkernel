// node tools/xnu-node/prompt.test.ts: PromptTail decides as the old `(tail + s).slice(-1 MiB)` + one regex did
import assert from 'node:assert/strict';
import { PromptTail } from './prompt.ts';
const OLD = '(?:^|\\n)[^\\n\\x1b]*(?:I have no name!# |[#$] $)|xnu-wasm# ';
let rnd = 12345; const r = (n) => { rnd = (rnd * 1103515245 + 12345) >>> 0; return (rnd >>> 8) % n; };
const pieces = ['\n', 'abc', 'root# ', '\x1b[A', 'xnu-wasm# ', 'I have no name!# ', '$ ', '# ', 'log line with # in it', '\r\n', 'x'.repeat(50), 'daemon: $ x ', '\x1b[2Kxnu', '-wasm# ', 'I have no ', 'name!# ', 'x'];
let checks = 0, hits = 0;
for (const custom of ['', 'xnu-wasm# ', 'root# ', 'a(b|c)+', '(?:^|\\n)\\$ $']) {
  for (let run = 0; run < 4000; run++) {
    const now = new PromptTail(custom), re = custom ? new RegExp(custom) : new RegExp(OLD);
    let old = '', dirty = true, cached = false;
    for (let i = 0; i < 60; i++) {
      for (let k = r(4); k >= 0; k--) { let s = ''; for (let j = r(3); j >= 0; j--) s += pieces[r(pieces.length)]; now.push(s); old = (old + s).slice(-(1 << 20)); dirty = true; }
      if (r(3) === 0) {
        if (dirty) { cached = re.test(old); dirty = false; }
        assert.equal(now.has(), cached, `custom ${JSON.stringify(custom)} run ${run}: ${JSON.stringify(old.slice(-200))}`);
        checks++; if (cached) hits++;
        if (cached && r(2)) { now.reset(); old = ''; dirty = true; cached = false; }
      }
    }
  }
}
// floods: output of more than the 1 MiB window after a prompt (the old code forgets the prompt then)
for (let run = 0; run < 30; run++) {
  const now = new PromptTail(), re = new RegExp(OLD); let old = '';
  for (let i = 0; i < 14; i++) {
    const s = r(3) === 0 ? pieces[4] + '\n' : r(4) === 0 ? pieces[2] + '\n' : 'y'.repeat(r(2) ? 400000 : 900) + (r(3) ? '\n' : '');
    now.push(s); old = (old + s).slice(-(1 << 20)); assert.equal(now.has(), re.test(old), `flood ${run} ${i}`); checks++;
  }
}
// the cost of a full window: 20000 writes of 81 bytes after the window is full
const p = new PromptTail(); p.push('y'.repeat((1 << 20) - 5) + '\n'); const t0 = performance.now();
for (let i = 0; i < 20000; i++) { p.push('x'.repeat(80) + '\n'); p.has(); }
console.log(`ok: ${checks} checks equal to the old decision (${hits} positive); ${((performance.now() - t0) / 20000 * 1000).toFixed(1)} us per write+search with a full window (old: ~60 us + a 3 ms search)`);
