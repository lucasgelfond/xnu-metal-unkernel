// The display's copy path converts a surface's pixels to the BGRA scanout (port/iokit-wasm/wasm_scanout.h,
// XNUWasmDisplay.cpp present). No boot: the header is compiled for this host with clang and compared with
// JavaScript's own half floats, all 65536 of them.
//   node --test tests/gpu/scanout-format.test.ts     (Node 24: Float16Array)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scanout-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
fs.writeFileSync(path.join(dir, 't.c'), `#include <stdio.h>
#include <stdlib.h>
#include "wasm_scanout.h"
int main(int c, char **v) { uint32_t fmt = strtoul(v[1], 0, 16), n = atoi(v[2]), bpp = scanout_bytes_per_pixel(fmt);
  uint8_t *s = malloc(n * bpp + 1), *d = malloc(n * 4 + 1); d[n * 4] = 0xa5; if (fread(s, bpp, n, stdin) != n) return 1;
  scanout_row(d, s, n, fmt); if (d[n * 4] != 0xa5) return 2; fwrite(d, 4, n, stdout); return 0; }`);
execFileSync('clang', ['-O1', '-Wall', '-Werror', '-fsanitize=undefined', '-fno-sanitize-recover=all', '-I', path.join(root, 'port/iokit-wasm'), '-o', path.join(dir, 't'), path.join(dir, 't.c')]);
const row = (fmt, buf, n) => execFileSync(path.join(dir, 't'), [fmt, String(n)], { input: buf, maxBuffer: 1 << 26 });
const BGRA = '42475241', RGhA = '52476841';
const byte = (f) => (f > 0 ? Math.min(255, Math.floor(f * 255 + 0.5)) : 0);   // NaN and negatives: 0

test('every half float, in each channel', () => {
  const u = new Uint16Array(65536).map((_, i) => i), f = new (globalThis as any).Float16Array(u.buffer);
  for (const ch of [0, 1, 2]) {
    const px = new Uint16Array(65536 * 4);
    for (let i = 0; i < 65536; i++) px[i * 4 + ch] = i;
    const out = row(RGhA, Buffer.from(px.buffer), 65536);
    for (let i = 0; i < 65536; i++) {
      const want = [0, 0, 0, 255]; want[2 - ch] = byte(f[i]);
      assert.deepEqual([...out.subarray(i * 4, i * 4 + 4)], want, `channel ${ch}, half 0x${i.toString(16)} = ${f[i]}`);
    }
  }
});
test('a half-float row keeps its pixels in place (copied raw, each became two)', () => {
  const px = new (globalThis as any).Float16Array([1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1, 0.5, 0.5, 0.5, 1, 4, -1, NaN, 0]);
  assert.deepEqual([...row(RGhA, Buffer.from(px.buffer), 5)], [0, 0, 255, 255, 0, 255, 0, 255, 255, 0, 0, 255, 128, 128, 128, 255, 0, 0, 255, 255]);
});
test('BGRA is copied as it is', () => {
  const b = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 7) & 255));
  assert.deepEqual(row(BGRA, b, 1024), b);
});
