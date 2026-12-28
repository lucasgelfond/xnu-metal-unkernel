// Dedicated codec Worker for parallel LZ4 + SHA-256 snapshot save and restore (spawned by web/snapshot.ts).
import { createLz4 } from './snap-lz4.ts';

const lz4 = createLz4();
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const sha16 = async (u8) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', u8)).subarray(0, 16));

let sabU8 = null;
let scratch = null;
let chain = Promise.resolve();

function getScratch(len) {
  if (!scratch || scratch.byteLength < len) scratch = new Uint8Array(len);
  return scratch.subarray(0, len);
}

async function handle(m) {
  if (m.type === 'init') {
    sabU8 = m.sab ? new Uint8Array(m.sab) : null;
    return;
  }
  const { id, op } = m;
  try {
    if (op === 'save') {
      let buf;
      if (m.b) {
        buf = m.b;
      } else {
        const view = sabU8.subarray(m.off, m.off + m.len);
        if (lz4.isZero(view)) { postMessage({ id, zero: true }); return; }
        buf = getScratch(m.len);
        buf.set(view);
      }
      const th = performance.now();
      const hh = await sha16(buf);
      const hashMs1 = performance.now() - th;
      if (m.prevHash && hh === m.prevHash) {
        postMessage({ id, reused: true, hashMs: hashMs1 });
        return;
      }
      const tp = performance.now();
      const z = lz4.compress(buf);
      const packMs = performance.now() - tp;
      const tz = performance.now();
      const zh = await sha16(z);
      const hashMs = hashMs1 + (performance.now() - tz);
      postMessage({ id, h: hh, z, zh, hashMs, packMs }, [z.buffer]);
    } else if (op === 'restore') {
      const tu = performance.now();
      const b = lz4.decompress(m.z, m.len);
      const unpackMs = performance.now() - tu;
      const th = performance.now();
      const hh = await sha16(b);
      const hashMs = performance.now() - th;
      if (hh !== m.expectedH) throw new Error(`unit ${m.idx} differs from the saved one (damaged file)`);
      if (sabU8 && m.off !== undefined) {
        const tc = performance.now();
        sabU8.set(b, m.off);
        postMessage({ id, ok: true, unpackMs, hashMs, copyMs: performance.now() - tc });
      } else {
        postMessage({ id, ok: true, b, unpackMs, hashMs, copyMs: 0 }, [b.buffer]);
      }
    }
  } catch (e) {
    postMessage({ id, error: String((e && e.message) || e) });
  }
}

self.onmessage = ({ data }) => {
  chain = chain.then(() => handle(data));
};
