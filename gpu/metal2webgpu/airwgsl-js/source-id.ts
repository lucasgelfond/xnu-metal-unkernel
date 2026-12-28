// Is an airwgsl_js.wasm built from this checkout's third_party/AirWgsl and lib.rs? (build.rs puts the same number in the module)
//   node source-id.ts [MODULE]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export function sourceId() {
  const vendor = path.join(here, '../../../third_party/AirWgsl'), patches = path.join(vendor, 'patches'), M = (1n << 64n) - 1n;
  let h = 0xcbf29ce484222325n;
  const add = (b) => { for (const x of b) h = ((h ^ BigInt(x)) * 0x100000001b3n) & M; };
  const sh = fs.readFileSync(path.join(here, 'source.sh'), 'utf8');
  for (const k of ['AIRWGSL_REV', 'AIRWGSL_TREE']) add(Buffer.from(new RegExp(`^${k}=(\\S+)`, 'm').exec(sh)[1]));   // (source.sh checks the vendored tree against them)
  for (const f of [...fs.readdirSync(patches).filter((f) => f.endsWith('.patch')).sort().map((f) => path.join(patches, f)), path.join(vendor, 'intrinsics.toml'), path.join(here, 'src/lib.rs')]) add(fs.readFileSync(f));
  return h.toString(16).padStart(16, '0');
}
export function moduleId(bytes) {
  const x = new WebAssembly.Instance(new WebAssembly.Module(bytes), {}).exports as any;
  if (!x.m2w_source) return 'none (built before 2026-11-30)';
  x.m2w_source();
  return JSON.parse(new TextDecoder().decode(new Uint8Array(x.memory.buffer, x.m2w_result_ptr(), x.m2w_result_len())));
}
export function checkModule(file) {
  const bytes = fs.readFileSync(file), [have, want] = [moduleId(bytes), sourceId()];
  if (have !== want) throw new Error(`${file} is not built from these sources (module ${have}, third_party/AirWgsl and airwgsl-js ${want}): rebuild it with gpu/metal2webgpu/airwgsl-js/default.sh`);
  return bytes;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2]) { try { checkModule(process.argv[2]); console.log(`${process.argv[2]}: ${sourceId()}`); } catch (e) { console.error(e.message); process.exit(1); } } else console.log(sourceId());
}
