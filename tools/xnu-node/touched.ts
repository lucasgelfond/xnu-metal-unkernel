// touchedPages(arrayBuffer): a Uint8Array, 1 per 16 KiB page that may hold anything, or null (not macOS, no compiler, XNU_SNAPSHOT_SCAN=1):
// everything is then read. tools/xnu-node/touched.c, built once per source and Node version into work/touched/.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

let addon;
function load() {
  if (process.platform !== 'darwin') return null;
  const src = fileURLToPath(new URL('./touched.c', import.meta.url)), include = path.join(path.dirname(fs.realpathSync(process.execPath)), '..', 'include', 'node');
  if (!fs.existsSync(path.join(include, 'node_api.h'))) return null;
  const dir = process.env.XNU_TOUCHED_DIR ?? fileURLToPath(new URL('../../work/touched/', import.meta.url));
  const key = crypto.createHash('sha256').update(fs.readFileSync(src)).update(process.version + process.arch).digest('hex').slice(0, 16), out = path.join(dir, `touched-${key}.node`);
  if (!fs.existsSync(out)) {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${out}.${process.pid}`;
    execFileSync('clang', ['-O1', '-bundle', '-undefined', 'dynamic_lookup', '-DNAPI_VERSION=8', '-I', include, '-o', tmp, src], { stdio: 'pipe' });
    fs.renameSync(tmp, out);
  }
  return createRequire(import.meta.url)(out);
}
export function touchedPages(buffer) {
  if (process.env.XNU_SNAPSHOT_SCAN === '1' || !(buffer instanceof ArrayBuffer)) return null;
  if (addon === undefined) { try { addon = load(); } catch { addon = null; } }
  return addon?.touched(buffer) ?? null;
}
