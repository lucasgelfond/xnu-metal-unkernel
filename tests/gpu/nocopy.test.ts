// No-copy buffers over ordinary memory (gpu/metal2webgpu/guest/m2w_guest.c), natively on the Mac: tests/gpu/nocopy-native.c
//   node --test tests/gpu/nocopy.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
test('ordinary memory is never given to the host; only the buffer changes', { skip: process.platform === 'darwin' ? false : 'macOS only' }, () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'nocopy-')), src = path.join(root, 'tests/gpu/nocopy-native.c'), q: any = { stdio: ['ignore', 'pipe', 'pipe'] };
  try {
    execFileSync('clang', ['-O1', '-g', '-w', '-DINTERPOSE', '-dynamiclib', '-framework', 'IOKit', '-framework', 'CoreFoundation', '-o', path.join(d, 'i.dylib'), src], q);
    execFileSync('clang', ['-O1', '-g', '-w', '-framework', 'IOKit', '-framework', 'CoreFoundation', '-lobjc', '-o', path.join(d, 't'), src, path.join(root, 'gpu/metal2webgpu/guest/m2w_guest.c')], q);
    for (const old of [false, true]) {
      const r = spawnSync(path.join(d, 't'), [], { encoding: 'utf8', timeout: 60000, env: { ...process.env, DYLD_INSERT_LIBRARIES: path.join(d, 'i.dylib'), ...(old ? { OLD_KERNEL: '1' } : {}) } });
      assert.equal(r.status, 0, `${old ? 'an old kernel: ' : ''}${r.signal ?? ''}\n${r.stdout}${r.stderr}`); assert.doesNotMatch(r.stdout, /WRONG|is not in the arena/);
      assert.ok(r.stdout.match(/^ok /gm).length >= 11);
    }
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
