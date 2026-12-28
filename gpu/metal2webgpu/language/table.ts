// The language table: Metal Shading Language's builtins, over every value type, each compiled by this Mac's runtime compiler, translated,
// and (kernels over buffers and a texture, fragment functions of a position) run on real Metal and on ours, the results compared.
//   node gpu/metal2webgpu/language/table.ts [--only REGEX] [--no-values] [--update]   (AW_NAMES=FILE: every air.* name met)
// Sources: third_party/AirWgsl/upstream/corpus/generate.py (AGPL-3.0-only, run, not included). Work in a temporary directory.
// Table: language/table.tsv: chapter, builtin, then how many of its typed forms are: not MSL (the compiler refuses), exact (bytes
// equal), close (floats, each element within the tolerance below of Metal's; ulp= the most any of them is off), bounded (not
// that near Metal's result, which is a fast approximation: ours is within TRUE_ULP of the true value), differ, translated (not run), refused
// (and for what). Gate: none of the good counts may shrink, none of ulp= or differ= may grow (exit 1).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.join(here, '../../..'), args = process.argv.slice(2), opt = (n) => { const i = args.indexOf(n); return i < 0 ? null : args[i + 1]; };
const only = opt('--only') && new RegExp(opt('--only')), T = process.env.LANG_DIR ?? fs.mkdtempSync(path.join(os.tmpdir(), 'lang-'));
const cc = (src, out, ...more) => execFileSync('clang', ['-fobjc-arc', '-O1', '-w', '-framework', 'Foundation', ...more, '-o', path.join(T, out), src], { stdio: ['ignore', 'ignore', 'inherit'] });
fs.mkdirSync(T, { recursive: true });
cc(path.join(root, 'gpu/metal2webgpu/tools/msl2metallib.m'), 'msl'); cc(path.join(here, 'native.m'), 'native', '-framework', 'Metal');
execFileSync('python3', ['-I', '-B', path.join(root, 'third_party/AirWgsl/upstream/corpus/generate.py'), path.join(T, 'corpus')], { stdio: 'ignore' });
const manifest = JSON.parse(fs.readFileSync(path.join(T, 'corpus/manifest.json'), 'utf8')).groups, extra = fs.readFileSync(path.join(here, 'extra.metal'), 'utf8');
fs.writeFileSync(path.join(T, 'corpus/msl/extra.metal'), extra); manifest.push({ name: 'extra', chapter: 'extra', file: 'msl/extra.metal', variants: [...extra.matchAll(/^\/\/ variant (\d+): (.*)$/mg)].reduce((v, m) => { v[+m[1]] = { params: JSON.parse(m[2]) }; return v; }, [{ params: {} }]) });
const groups = manifest.filter((g) => !only || only.test(g.name));
// ---- compile each group, dropping the forms the compiler refuses
const forms = [];   // { group, chapter, name, builtin, fn, msl, run, input }
const scalar = (p) => { const t = [].concat(p.args ?? [], p.type ?? [], p.from ?? [], p.src ?? [])[0]; return typeof t === 'string' ? t.replace(/\d.*$/, '') : 'float'; };
const inputOf = (p) => ({ bool: 'bool', half: 'half', bfloat: 'bfloat', float: 'float' }[scalar(p)] ?? 'int');
let compiled = 0;
const builtinOf = (g, p) => p.fn ?? p.builtin ?? p.op ?? p.method ?? g.name;
// The corpus says what compiles; to be run and compared, a form must be defined by MSL and say what its result is:
const WIDTH = { bool: 0, char: 3, uchar: 3, short: 7, ushort: 7, int: 15, uint: 15, long: 31, ulong: 31 };
function defined(text, g) {
  // a result's element type (5 float, 3 half, 1: equal or not), at 8192 bytes after it
  text = text.replace('template <typename X> static inline void sink(device uchar *r, X v) { *(device X *)r = v; }', `template <typename X> struct El { static constant constexpr uchar v = 0; };
template <> struct El<float> { static constant constexpr uchar v = 4; }; template <> struct El<half> { static constant constexpr uchar v = 2; };
template <int N> struct El<vec<float, N>> { static constant constexpr uchar v = 4; }; template <int N> struct El<vec<half, N>> { static constant constexpr uchar v = 2; };
template <int C, int R> struct El<matrix<float, C, R>> { static constant constexpr uchar v = 4; }; template <int C, int R> struct El<matrix<half, C, R>> { static constant constexpr uchar v = 2; };
template <typename X> static inline void sink(device uchar *r, X v) { *(device X *)r = v; r[8192] = El<X>::v + 1; }`);
  // a fragment function's result as bits, where it goes through fold alone
  text = text.replace(/template <typename X> static inline float4 fold\(X v\)\n\{[\s\S]*?\n\}/, `template <typename X> static inline uint4 fold(X v)
{
    thread uchar *p = (thread uchar *)&v; uint4 o = 0;
    for (uint k = 0; k < 16; k++) if (k < sizeof(X)) o[k / 4] |= uint(p[k]) << (8 * (k & 3));
    return o;
}`);
  return text.split(/^(?=\/\/ variant \d+:)/m).map((v) => {
    v = v.replace(/^S\((\d+), (.*)\)$/m, (_, n, a) => `constexpr sampler s${n}(${a});\nfragment float4 v${n}(FragIn in [[stage_in]], constant uchar *in_bytes [[buffer(0)]], texture2d<float> tex [[texture(0)]])\n{ uint i = uint(in.pos.x); float4 acc = float4(0.0f); constant float *a0 = (constant float *)in_bytes; acc += fold(tex.sample(s${n}, float2(a0[i], a0[i + 20] * 0.5) * in.pos.y)); return acc; }\n`);   // (extra.metal)
    if (/^fragment float4 v\d+\(FragIn in/m.test(v)) v = v.replace(/fragment float4/, 'fragment uint4').replace('float4 acc = float4(0.0f);', 'uint4 acc = 0;');
    const t = /"type": "([a-z]+)\d?"/.exec(v)?.[1];
    if (/(extract|insert)_bits/.test(v) && t in WIDTH) {   // a range past the width is undefined
      const m = WIDTH[t], n = m ? m : 1;
      v = v.replace(/extract_bits\(a0\[i\], a1\[i\], a2\[i\]\)/, `extract_bits(a0[i], a1[i] & ${m}, a2[i] & ${n})`).replace(/insert_bits\(a0\[i\], a1\[i\], a2\[i\], a3\[i\]\)/, `insert_bits(a0[i], a1[i], a2[i] & ${m}, a3[i] & ${n})`);
    }
    v = v.replace('get_sample_position(uint(a0[i]))', 'get_sample_position(i & 0)');   // (the target has one sample)
    const sg = /(simd|quad)_(broadcast|shuffle\w*)\(/.exec(v);
    if (sg && /^\s*kernel/m.test(v)) {   // in range, a lane or a distance that is every thread's; lanes past an end are undefined
      const w = sg[1] === 'simd' ? 32 : 4, k = { broadcast: '3', shuffle: `(i * 5 % ${w})`, shuffle_xor: '2' }[sg[2]] ?? '1';
      v = v.replace(/ushort\(a\d\[i\]\)/, `ushort(${k})`).replace(/ushort\(a\d\[i \+ 1\]\)/, 'ushort(4)');
      if (sg[2] === 'shuffle_up') v = v.replace(/sink\(r \+ i \* 64, (.*)\);$/m, `auto x = $1; sink(r + i * 64, i % ${w} >= 1 ? x : a0[i]);`);
      if (sg[2] === 'shuffle_down') v = v.replace(/sink\(r \+ i \* 64, (.*)\);$/m, `auto x = $1; sink(r + i * 64, i % ${w} < ${w - 1} ? x : a0[i]);`);
    }
    const it = /^struct (Sv(\d+)) \{ float4 pos \[\[position\]\]; interpolant<(\w+), [\w:]+> v/m.exec(v);
    if (it) v = v.replace(/fragment float4/, 'fragment uint4').replace('+ float4(a0[i])', '+ uint4(uint(a0[i] * 0.0f))') + `struct Vv${it[2]} { float4 pos [[position]]; ${it[3]} v [[user(v)]]; };\nvertex Vv${it[2]} vs${it[2]}(uint id [[vertex_id]]) { Vv${it[2]} o; o.pos = float4(id == 1 ? 3 : -1, id == 2 ? 3 : -1, 0, 1) * (1 + id); o.v = ${it[3]}(id == 1 ? 2.5 : 0.25 * (id + 1)); return o; }\n`;
    if (g.chapter === 'pixel') v = v.replace('p[i + 1] =', 'p[i + 32] =');   // (not what another thread reads)
    if (g.chapter === 'atomic') {   // threadgroup memory starts undefined; a thread has its own cell of it
      const type = /threadgroup (atomic\S*) tg\[8\];/.exec(v)?.[1];
      if (type) v = v.replace(/tg\[8\];/, `tg[8];\n    atomic_store_explicit(&tg[i & 7], ${{ atomic_bool: 'true', atomic_float: '1.5f' }[type] ?? (type.includes('long') ? '5' : '5')}, memory_order_relaxed);`);
    }
    return v;
  }).join('');
}
// how a form is run, if it is: { run, chapter-specific arguments for native.m and for ours }
const TYPES = { texture1d: 0, texture1d_array: 1, texture2d: 2, texture2d_array: 3, texture2d_ms: 4, texturecube: 5, texturecube_array: 6, texture3d: 7, texture2d_ms_array: 8, depth2d: 2, depth2d_array: 3, depthcube: 5, depthcube_array: 6, depth2d_ms: 4, depth2d_ms_array: 8 };
function shape(g, p, v) {
  const wide = /simd|quad/.test(v);   // (one group of 64 threads: two SIMD-groups)
  if (wide && /helper|barrier|ballot|active|vote|broadcast\(|shuffle/.test(v) && /^fragment/m.test(v)) return { run: false };
  if (/^\s*kernel void v\d+\(device const uchar \*in_bytes \[\[buffer\(0\)\]\], device uchar \*r \[\[buffer\(30\)\]\], uint i \[\[thread_position_in_grid\]\]\)/m.test(v) && !/thread_index/.test(v)) return wide ? { run: true, stage: 'kernel', groups: 1, per: 64, wide: true } : { run: true, stage: 'kernel', groups: g.chapter === 'atomic' ? 2 : 4, always: true };
  const tex = /\b(texture\w+|depth\w+)<(\w+)(?:, access::(\w+))?> tex \[\[texture\(0\)\]\]/.exec(v), fragment = /^fragment (uint4|float4|half4) v\d+\(FragIn in \[\[stage_in\]\], constant uchar \*in_bytes \[\[buffer\(0\)\]\](?:, (?:texture|depth)\w+<[^>]*> tex \[\[texture\(0\)\]\])?(?:, sampler s \[\[sampler\(0\)\]\])?\)/m.exec(v);
  const inter = /^fragment uint4 v(\d+)\(Sv\d+ in \[\[stage_in\]\], constant float \*a0 \[\[buffer\(0\)\]\]\)/m.exec(v);
  if (inter) return { run: true, stage: 'fragment', groups: 4, vs: `vs${inter[1]}`, el: { half: 2, float: 4 }[scalar(p)] ?? 0, input: 'texel.in' };
  const kernel = tex && /^\s*kernel void v\d+\(device const uchar \*in_bytes \[\[buffer\(0\)\]\], (?:texture|depth)\w+<[^>]*> tex \[\[texture\(0\)\]\](?:, sampler s \[\[sampler\(0\)\]\])?, device uchar \*r \[\[buffer\(30\)\]\], uint i \[\[thread_position_in_grid\]\]\)/m.test(v);
  if (!fragment && !kernel) return { run: false };
  const out: Record<string, any> = { run: true, stage: kernel ? 'kernel' : 'fragment', groups: 4, ...(fragment && fragment[1] !== 'uint4' ? { float: true } : {}), el: { half: 2, float: 4 }[scalar(p)] ?? 0 };
  if (tex) {
    const [, name, comp, access = 'sample'] = tex, type = TYPES[name], depth = name.startsWith('depth'), ms = /_ms/.test(name), write = access === 'write' || access === 'read_write', method = p.method ?? '';
    if (type === undefined || type === 8) return { run: false };   // (multisampled arrays: not offered, and refused as textures)
    const fmt = ms && /int/.test(comp) ? (comp[0] === 'u' ? 113 : 114) : depth ? 250 : write ? { float: 125, half: 115, int: 124, uint: 123, short: 114, ushort: 113 }[comp] : { float: 70, half: 70, int: 124, uint: 123, short: 114, ushort: 113 }[comp], one = type < 2, cube = type === 5 || type === 6;
    out.tex = { type, format: fmt, w: 8, h: one ? 1 : 8, d: type === 7 ? 8 : 1, layers: [1, 3, 6, 8].includes(type) ? 2 : 1, mips: one || ms ? 1 : 2, samples: ms ? 4 : 1, usage: 1 | (write ? 2 : 0) | (ms ? 4 : 0) };
    out.written = write && /^write/.test(method); out.sampler = /compare/.test(method) ? 'compare' : fmt === 70 || depth ? 'linear' : 'nearest';
    out.el = /calculate|get_|is_null/.test(method) ? (/calculate/.test(method) ? 4 : 0) : depth ? 4 : { float: 4, half: 2 }[comp] ?? 0;   // (depth reads give float; of half: the same)
    if (depth && comp === 'half') out.el = 2;
    out.input = /^write|^read|^get/.test(method) || one ? (one ? 'texel0.in' : 'texel.in') : 'coord.in';
  }
  return out;
}
function build(g) {
  const src = defined(fs.readFileSync(path.join(T, 'corpus', g.file), 'utf8'), g), parts = src.split(/^\/\/ variant (\d+):.*$/m), head = parts[0], vs = new Map();
  for (let i = 1; i < parts.length; i += 2) vs.set(+parts[i], parts[i + 1]);
  const dead = new Map(), lib = path.join(T, g.name + '.metallib'), tmp = path.join(T, g.name + '.metal');
  for (let round = 0; round < 64; round++) {
    let text = head, line = head.split('\n').length; const at = [];
    for (const [k, v] of vs) if (!dead.has(k)) { const s = `// variant ${k}${v}`; at.push([line, k]); text += s; line += s.split('\n').length - 1; }
    fs.writeFileSync(tmp, text);
    const r = spawnSync(path.join(T, 'msl'), [tmp, lib, '-std=metal3.1'], { encoding: 'utf8', maxBuffer: 1 << 28 });
    if (r.status === 0) return { lib, vs, dead };
    let n = 0;
    for (const m of r.stderr.matchAll(/program_source:(\d+):\d+: (?:fatal )?error: (.*)/g)) { const L = +m[1]; let k = null; for (const [l, v] of at) { if (l > L) break; k = v; } if (k !== null && !dead.has(k)) { dead.set(k, m[2]); n++; } }
    if (!n) return { lib: null, vs, dead, error: r.stderr.slice(0, 200) };
  }
  return { lib: null, vs, dead, error: 'rounds' };
}
for (const g of groups) {
  const b = build(g); compiled++;
  for (const [k, v] of b.vs) {
    if (k === 0) continue;
    const p = g.variants[k]?.params ?? {};
    forms.push({ group: g.name, chapter: g.chapter, builtin: String(builtinOf(g, p)), params: p, srgb: /unpack_unorm4x8_srgb_to_float/.test(v), fn: `v${k}`, msl: b.lib && !b.dead.has(k), error: b.dead.get(k) ?? b.error, lib: g.name + '.metallib', input: inputOf(p) + '.in',
      ...shape(g, p, v) });
  }
  fs.rmSync(path.join(T, g.name + '.metal'), { force: true });
}
console.error(`${groups.length} groups, ${forms.length} forms, ${forms.filter((f) => f.msl).length} compile`);
// ---- inputs, a file a scalar type: 4 arguments of 4096 bytes
{
  let s = 7; const rnd = () => ((s = (Math.imul(s, 1103515245) + 12345) >>> 0) >>> 8) / 16777216;
  const F = [0, 1, -1, 0.5, 2, -0.25, 3.75, 1e-3, 100.5, -7.125, 0.1, 0.9], half = (x) => { const f = new Float32Array([x]), u = new Uint32Array(f.buffer)[0], e = (u >>> 23 & 255) - 112; return e <= 0 ? (u >>> 16 & 0x8000) : (u >>> 16 & 0x8000) | e << 10 | (u >>> 13 & 1023); };
  const make = (name, n, w) => { const b = Buffer.alloc(16384); for (let i = 0; i < 16384 / n; i++) w(b, i, i % 4096 < F.length ? F[(i + (i >> 8)) % F.length] : (rnd() * 8 - 4)); fs.writeFileSync(path.join(T, name + '.in'), b); };
  make('float', 4, (b, i, x) => b.writeFloatLE(x, i * 4)); make('half', 2, (b, i, x) => b.writeUInt16LE(half(x), i * 2));
  // texture coordinates; and for texels, levels, layers and samples: 0 or 1, what is written the same for the same texel
  make('coord', 4, (b, i) => b.writeFloatLE((i * 29 % 64) / 33 + 0.01, i * 4)); make('texel', 4, (b, i) => b.writeFloatLE((i & 1) + 0.25, i * 4)); make('texel0', 4, (b, i) => b.writeFloatLE(0.375, i * 4));
  make('bfloat', 2, (b, i, x) => b.writeUInt16LE(new Uint32Array(new Float32Array([x]).buffer)[0] >>> 16, i * 2)); make('bool', 1, (b, i) => { b[i] = rnd() > 0.5 ? 1 : 0; }); make('int', 1, (b, i) => { b[i] = i % 7 === 0 ? 0 : i % 11 === 0 ? 255 : rnd() * 256; });
}
// ---- translation of every form (the scan, natively)
const tree = path.join(T, 'tree');
execFileSync(path.join(root, 'gpu/metal2webgpu/airwgsl-js/source.sh'), [tree], { stdio: 'ignore' });
const A = path.join(tree, 'third_party/AirWgsl'); fs.copyFileSync(path.join(root, 'gpu/metal2webgpu/scan/scan.rs'), path.join(A, 'patched/examples/scan.rs'));
const target = process.env.CARGO_TARGET_DIR ?? path.join(T, 'target');
execFileSync('cargo', ['build', '-q', '--release', '--example', 'scan'], { cwd: path.join(A, 'patched'), env: { ...process.env, CARGO_TARGET_DIR: target, AIRWGSL_INTRINSICS: path.join(A, 'intrinsics.toml') }, stdio: ['ignore', 'ignore', 'inherit'] });
fs.writeFileSync(path.join(T, 'libs.txt'), [...new Set(forms.filter((f) => f.msl).map((f) => path.join(T, f.lib)))].join('\n'));
const caps = JSON.parse(execFileSync(process.execPath, [path.join(root, 'gpu/metal2webgpu/scan/hostcaps.ts')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
execFileSync(path.join(target, 'release/examples/scan'), [path.join(T, 'libs.txt'), path.join(T, 'scan.tsv'), process.env.JOBS ?? '4', path.join(T, 'fns.tsv')], { env: { ...process.env, AW_FEATURES: caps.features.join(','), AW_WGSL: caps.wgsl_language_features.join(',') }, stdio: 'inherit' });
const result = new Map(fs.readFileSync(path.join(T, 'fns.tsv'), 'utf8').split('\n').filter(Boolean).map((l) => { const c = l.split('\t'); return [`${c[0]}\t${c[1]}`, c[3]]; }));
for (const f of forms) f.state = !f.msl ? 'not MSL' : (result.get(`${f.lib}\t${f.fn}`) ?? 'same as another') === 'ok' ? 'translated' : result.get(`${f.lib}\t${f.fn}`) ?? 'translated';
// ---- values: real Metal and ours
if (!args.includes('--no-values')) {
  const jobs = forms.filter((f) => f.msl && f.run && (f.always || f.state === 'translated')), OUT = 16384, TEX = 4096, REC = OUT + TEX + 1, KEEP = 32;   // (Metal's answers are read back in pieces of KEEP)
  const seed = Buffer.alloc(OUT); for (let i = 1024; i < 2048; i++) seed[i] = (i * 73 + (i >> 5) * 29) & 255; fs.writeFileSync(path.join(T, 'out.seed'), seed);
  const texels = Buffer.alloc(1 << 20); for (let i = 0; i < texels.length; i++) texels[i] = (i * 97 + (i >> 4) * 31 + (i >> 9) * 7) & 255; fs.writeFileSync(path.join(T, 'tex.seed'), texels);
  execFileSync(path.join(T, 'msl'), [path.join(here, 'aux.metal'), path.join(T, 'aux.metallib')]);
  // (a kernel Metal aborts on ends the program: noted, and the rest goes on)
  const all = path.join(T, 'native.out'); fs.writeFileSync(all, '');
  for (let at = 0; at < jobs.length;) {
    fs.writeFileSync(path.join(T, 'part.tsv'), jobs.slice(at).map((f) => JSON.stringify({ lib: f.lib, fn: f.fn, input: f.input, groups: f.groups, per: f.per, tex: f.tex, sampler: f.sampler, written: f.written, float: f.float, vs: f.vs })).join('\n') + '\n');
    spawnSync(path.join(T, 'native'), [T, path.join(T, 'part.tsv'), path.join(T, 'part.out')], { stdio: 'ignore', env: { ...process.env, MTL_DEBUG_LAYER: '0' } });
    const b = fs.readFileSync(path.join(T, 'part.out')), n = Math.floor(b.length / REC); fs.appendFileSync(all, b.subarray(0, n * REC)); at += n;
    if (at < jobs.length) { fs.appendFileSync(all, Buffer.alloc(REC)); at++; }
  }
  const want = fs.readFileSync(path.join(T, 'native.out')); console.error(`${jobs.length} run on Metal`);
  const { host, str, u64, f64 } = await import('../../../tests/gpu/harness.ts'); let H = null, P, done2 = 0;
  const h2 = (u) => { const e = u >> 10 & 31, m = u & 1023, s = u & 0x8000 ? -1 : 1; return e === 31 ? (m ? NaN : s * Infinity) : s * (e ? 2 ** (e - 15) * (1 + m / 1024) : m * 2 ** -24); };
  const ulpOf = (x, size) => { if (!x || !Number.isFinite(x)) return size === 2 ? 2 ** -24 : 2 ** -149; const e = Math.floor(Math.log2(Math.abs(x))); return size === 2 ? 2 ** Math.max(e - 10, -24) : 2 ** Math.max(e - 23, -149); };
  // how far an element may be from Metal's: so many units in the last place, or (a sum that cancels, a zero of sin) an absolute error
  const MAX = { 4: 64, 2: 6 }, ABS = { 4: 2 ** -20, 2: 2 ** -10 }, TRUE_ULP = { 4: 4, 2: 1 }, FILTERED = 2 ** -12;   // (a filtered texel, where ours is filtered in the shader)
  // what the host has said so far, with how often (a message is logged once)
  const problems = () => new Map([...H.g.report().matchAll(/problem x(\d+): (.*)/g)].map((m) => [m[2], +m[1]]));
  // known and said (docs/shader-translation.md): what WebGPU has no exact or near form of and is drawn rather than refused
  const APPROXIMATE = new Set(['linear, anisotropy 8, mip nearest']);
  const f32 = Math.fround, TRUE = { tanh: Math.tanh, tan: Math.tan, asinh: Math.asinh, acosh: Math.acosh };
  const srgb = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  // the true value of element e of thread t, of the functions Metal's fast formulas are poor at
  const READ = { bool: [1, (b, i) => b[i]], char: [1, (b, i) => b.readInt8(i)], uchar: [1, (b, i) => b[i]], short: [2, (b, i) => b.readInt16LE(i)], ushort: [2, (b, i) => b.readUInt16LE(i)], int: [4, (b, i) => b.readInt32LE(i)], uint: [4, (b, i) => b.readUInt32LE(i)],
    long: [8, (b, i) => Number(b.readBigInt64LE(i))], ulong: [8, (b, i) => Number(b.readBigUInt64LE(i))], half: [2, (b, i) => h2(b.readUInt16LE(i))], float: [4, (b, i) => b.readFloatLE(i)] };
  const truth = (f, inb, t, e) => {   // [value, the magnitude its error is relative to] or null
    const p = f.params, a = /^([a-z]+)(\d?)$/.exec(String([].concat(p.args ?? p.type ?? [])[0] ?? ''));
    if (!a || !READ[a[1]]) return null;
    const n = +(a[2] || 1), [size, rd] = READ[a[1]], el = (k, j, w = n) => rd(inb, k * 4096 + t * size * (w === 3 ? 4 : w) + j * size);
    let v = null;
    if (TRUE[p.fn] && p.args?.length === 1) v = TRUE[p.fn](f32(el(0, e)));
    if (f.srgb) { const c = inb[t * size + e] / 255; v = e === 3 ? c : srgb(c); }
    if (p.format === 'srgba8unorm') { const c = seed[1024 + t * 4 + e] / 255; v = e === 3 ? c : srgb(c); }
    if (v !== null) return [v, v];
    if (/^(simd|quad)_sum$/.test(p.fn) && f.stage === 'kernel') { const w = p.fn[0] === 's' ? 32 : 4, base = t - t % w; let sum = 0, mag = 0; for (let k = 0; k < w; k++) { const x = rd(inb, (base + k) * size * (n === 3 ? 4 : n) + e * size); sum += x; mag += Math.abs(x); } return [sum, mag]; }
    if (p.fn === 'refract' && a[1] === 'half') {
      const I = [...Array(n).keys()].map((j) => el(0, j)), N = I.map((_, j) => el(1, j)), eta = el(2, 0, 1), d = I.reduce((x, y, j) => x + y * N[j], 0), k = 1 - eta * eta * (1 - d * d), terms = I.reduce((x, y, j) => x + Math.abs(y * N[j]), 0);
      if (k < 0) return [0, 1];
      const r = eta * d + Math.sqrt(k); return [eta * I[e] - r * N[e], 4 * (Math.abs(eta * I[e]) + (Math.abs(eta) * terms + Math.sqrt(k)) * Math.abs(N[e]))];   // (a sum of products in half, in an order fast math may choose)
    }
    return null;
  };
  // a conversion to bool is whether it is not zero (MSL 2.21); this Mac's Metal gives 0 for every ulong2, ulong3 and ulong4
  const bool = (f, inb, t, e) => { const m = /^([a-z]+)([234])$/.exec(f.params.from ?? ''); if (!m || !READ[m[1]]) return null; const n = +m[2], [size, rd] = READ[m[1]]; return rd(inb, t * size * (n === 3 ? 4 : n) + e * size) !== 0 ? 1 : 0; };
  // bytes MSL leaves undefined: the fourth lane of a three-lane vector seen as another type
  const undefinedFrom = (f, i) => { const m = /^([a-z]+)3$/.exec(f.params.from ?? ''); return m && f.chapter === 'conversion' && !/3$/.test(f.params.to) && i < 1024 && (i & 63) >= 3 * READ[m[1] === 'bfloat' ? 'half' : m[1]][0]; };
  // pack_half_* of a float: Metal leaves out the conversion to half, codes are off by half's rounding
  const codes = (f, h, w) => { if (!/^pack_half_to/.test(f.params.fn ?? '') || !/^float/.test(f.params.type)) return false; const two = /16/.test(f.params.fn);
    for (let t = 0; t < 16; t++) for (let i = 0; i < 4; i += two ? 2 : 1) { const at = t * 64 + i, d = two ? h.readInt16LE(at) - w.readInt16LE(at) : h[at] - w[at]; if (Math.abs(d) > (two ? 16 : 1)) return false; } return true; };
  // [state, ulp] of a result against Metal's
  const judge = (f, h, w, inb) => {
    if (h.equals(w) || (f.stage === 'fragment' && h.subarray(0, 1024).equals(w.subarray(0, 1024)) && h.subarray(OUT).equals(w.subarray(OUT)))) return ['exact', 0];
    const O = 8192; let el = 0, worst = 0, bounded = false;
    for (let i = 0; i < 8192; i++) {
      if (f.stage === 'fragment') { if (i >= 1024) break; el = f.float ? 4 : f.el; }
      else if (w[O + i] !== h[O + i]) return ['differ', 0];
      else if (w[O + i]) el = w[O + i] - 1; else if (i % 64 === 0) el = 0;
      if (h[i] === w[i] || undefinedFrom(f, i)) continue;
      const is = f.params.to && /^bool/.test(f.params.to) && i < 1024 ? bool(f, inb, i >> 6, i & 63) : null;
      if (is !== null) { if (h[i] === is) { bounded = true; continue; } return ['differ', 0]; }
      if (!el || i >= (f.wide ? 4096 : 1024)) return codes(f, h, w) ? ['close', 0] : ['differ', 0];
      const at = i - i % el, x = el === 4 ? w.readFloatLE(at) : h2(w.readUInt16LE(at)), y = el === 4 ? h.readFloatLE(at) : h2(h.readUInt16LE(at));
      i = at + el - 1;
      if (x === y || (Number.isNaN(x) && Number.isNaN(y))) continue;
      const off = Math.abs(x - y) / ulpOf(x, el);
      const abs = f.tex && f.sampler === 'linear' && !f.written ? FILTERED : ABS[el];
      if (off <= MAX[el] || Math.abs(x - y) <= abs) { if (off <= MAX[el]) worst = Math.max(worst, Math.min(off, MAX[el])); continue; }
      const v = truth(f, inb, at >> 6, (at & 63) / el);
      if (v !== null && (Number.isNaN(v[0]) ? Number.isNaN(y) : Math.abs(y - v[0]) <= TRUE_ULP[el] * ulpOf(v[1], el))) { bounded = true; continue; }
      return [APPROXIMATE.has(f.params.sampler) ? 'approximate' : 'differ', 0];
    }
    if (f.written) {   // the texture: elements of its format
      const e2 = f.tex.format === 125 ? 4 : f.tex.format === 115 ? 2 : 0;
      for (let i = OUT; i < OUT + TEX; i += e2 || 1) { const x = e2 === 4 ? w.readFloatLE(i) : e2 ? h2(w.readUInt16LE(i)) : w[i], y = e2 === 4 ? h.readFloatLE(i) : e2 ? h2(h.readUInt16LE(i)) : h[i]; if (x === y || (Number.isNaN(x) && Number.isNaN(y))) continue; const off = Math.abs(x - y) / ulpOf(x, e2); if (!e2 || off > MAX[e2]) return ['differ', 0]; worst = Math.max(worst, off); }
    }
    return [bounded ? 'bounded' : 'close', Math.ceil(worst)];
  };
  const inputs = new Map(['float', 'half', 'bfloat', 'bool', 'int', 'coord', 'texel', 'texel0'].map((n) => [n + '.in', fs.readFileSync(path.join(T, n + '.in'))]));
  for (let k = 0; k < jobs.length; k += 64) {
    if (k % 256 === 0) { H = await host(); P = H.process(); }
    const part = jobs.slice(k, k + 64), libs = new Map(), cmds = []; let id = 1000 + k * 16;
    const ins = new Map(), out = [], samplers = new Map(), bpp = (f) => (f === 250 ? 2 : f === 70 ? 4 : f >= 123 && f <= 125 ? 16 : 8);
    const aux = ++id, auxb = fs.readFileSync(path.join(T, 'aux.metallib')), afn: Record<string, number> = {}; cmds.push([9, aux, H.put(auxb), auxb.length, H.alloc(1 << 12), 1 << 12]);
    for (const n of ['full', 'slope', 'fillf', 'filli', 'fillu']) cmds.push([10, afn[n] = ++id, aux, str(n), 0, str('')]);
    const none = Array(7).fill([0, 0, 0, 0, 1, 0, 1, 0, 15]).flat(), rpipe = (pid, vs, fs_, fmt, samples = 1, depth = 0) => [12, pid, vs, fs_, fs_ ? 1 : 0, fs_ ? fmt : 0, 0, 0, 0, 1, 0, 1, 0, 15, ...none, depth, 0, samples, 0, 0];
    const begin = (t, depth = 0) => [20, t ? 1 : 0, ...(t ? [t, 0, 0, 2, 1, 0, 0, 0, 0] : []), depth, 2, 1, f64(1), 0, 0, 0, 0], draw = [28, 3, 0, 3, 1, 0];
    for (const f of part) {
      if (!libs.has(f.lib)) { const b = fs.readFileSync(path.join(T, f.lib)); libs.set(f.lib, ++id); cmds.push([9, id, H.put(b), b.length, H.alloc(1 << 16), 1 << 16]); }
      if (!ins.has(f.input)) { const b = fs.readFileSync(path.join(T, f.input)); ins.set(f.input, ++id); cmds.push([1, id, b.length, H.put(b)]); }
      if (f.tex && !samplers.has(f.sampler)) { const l = f.sampler === 'nearest' ? 0 : 1; samplers.set(f.sampler, ++id); cmds.push([8, id, l, l, l + 1, 2, 2, 2, 1, f.sampler === 'compare' ? 1 : 0, u64(0), u64(0x447a0000), 1]); }
      const at = H.put(seed), fid = ++id, pid = ++id, bid = ++id, tid = f.tex ? ++id : 0; out.push([at, pid, bid, ins.get(f.input), tid]);
      cmds.push([10, fid, libs.get(f.lib), str(f.fn), 0], [1, bid, OUT, at]);
      if (f.tex) {
        const x = f.tex, b = bpp(x.format), cube = x.type === 5 || x.type === 6 ? 6 : 1; let off = 0;
        cmds.push([3, tid, x.type, x.format, x.w, x.h, x.d, x.mips, x.samples, x.layers, x.usage, 0, 0]);
        if (x.samples > 1) {
          const pp = ++id, depth = x.format === 250, ds = ++id;
          cmds.push(rpipe(pp, depth ? afn.slope : afn.full, depth ? 0 : afn[x.format === 123 || x.format === 113 ? 'fillu' : x.format === 124 || x.format === 114 ? 'filli' : 'fillf'], x.format, x.samples, depth ? 250 : 0), [13, ds, 7, depth ? 1 : 0, 0, 7, 0, 0, 0, 0, 0, 0, 7, 0, 0, 0, 0, 0], depth ? begin(0, tid) : begin(tid), [21, pp], [33, ds], draw, [30]);
        } else for (let l = 0; l < x.mips; l++) for (let z = 0; z < x.layers * cube; z++) { const w = Math.max(1, x.w >> l), h = Math.max(1, x.h >> l), dd = Math.max(1, x.d >> l), n = w * h * dd * b; cmds.push([6, tid, 0, 0, 0, w, h, dd, l, z, w * b, w * h * b, H.put(texels.subarray(off, off + n))]); off += n; }
      }
      if (f.stage === 'kernel') cmds.push([11, pid, fid]);
      else { const vs = f.vs ? ++id : afn.full; if (f.vs) cmds.push([10, vs, libs.get(f.lib), str(f.vs), 0]); cmds.push([3, bid + 100000, 2, f.float ? 125 : 123, 16, 4, 1, 1, 1, 1, 5, 0, 0], rpipe(pid, vs, fid, f.float ? 125 : 123)); }
    }
    const d1 = JSON.stringify(H.drops()); await P.run(...cmds); const made = P.problems(); if (JSON.stringify(H.drops()) !== d1 || made.length) console.error('setup:', made.join(' | ').slice(0, 400), JSON.stringify(H.g.drops().byProcess).slice(0, 300));
    for (const [i, f] of part.entries()) {
      const [at, pid, bid, inb, tid] = out[i], d0 = JSON.stringify(H.drops()), before = problems(), st = f.stage === 'kernel' ? 2 : 1, bound = [...(tid ? [[24, st, 0, tid], [25, st, 0, samplers.get(f.sampler)]] : [])];
      if (f.stage === 'kernel') await P.run([40], [41, pid], [22, 2, 0, inb, 0], [22, 2, 30, bid, 0], ...bound, [43, f.groups, 1, 1, f.per ?? 4, 1, 1], [44]);
      else await P.run(begin(bid + 100000), [21, pid], [22, 1, 0, inb, 0], ...bound, draw, [30], [7, bid + 100000, 0, 0, 0, 16, 4, 1, 0, 0, 256, 0, at]);
      const wr = Buffer.alloc(TEX);
      if (f.written) { const x = f.tex, b = bpp(x.format), cube = x.type === 5 || x.type === 6 ? 6 : 1, slices = Math.min(2, x.type === 7 ? x.d : x.layers * cube), to = H.alloc(TEX), rd = []; let off = 0;
        for (let l = 0; l < x.mips; l++) for (let z = 0; z < slices; z++) { const w = Math.max(1, x.w >> l), h = Math.max(1, x.h >> l); rd.push([7, tid, 0, 0, x.type === 7 ? z : 0, w, h, 1, l, x.type === 7 ? 0 : z, w * b, 0, to + off]); off += w * h * b; }
        await P.run(...rd); Buffer.from(H.u8.subarray(to, to + TEX)).copy(wr); }
      const lines = P.problems(), after = problems(), said = JSON.stringify(H.drops()) !== d0 ? [...lines, ...[...after].filter(([m, c]) => c > (before.get(m) ?? 0)).map(([m]) => m), 'dropped'] : lines, o = (k + i) * REC, w = want.subarray(o + 1, o + REC), h = Buffer.concat([H.u8.subarray(at, at + OUT), wr]);
      f.state = want[o] !== 1 ? 'Metal refuses' : said.length ? (f.state !== 'translated' ? f.state : /(?:family|compiler|refusal):([\w-]+)/.exec(said.join())?.[0] ?? 'host: ' + (said.find((x) => !/constants/.test(x)) ?? said[0]).replace(/^.*?op \d+: /, '').slice(0, 50)) : null;
      if (f.state === null) [f.state, f.ulp] = judge(f, h, w, inputs.get(f.input));
      if (/^host/.test(f.state) && process.env.LANG_SHOW) console.error(f.group, f.fn, JSON.stringify(f.params), said.join(' | ').slice(0, 300), JSON.stringify(H.g.drops().byProcess).slice(0, 300));
      if (f.state === 'differ' && process.env.LANG_DIR) fs.appendFileSync(path.join(T, 'differ.jsonl'), JSON.stringify({ group: f.group, fn: f.fn, params: groups.find((g) => g.name === f.group).variants[+f.fn.slice(1)].params, input: f.input, want: w.subarray(f.written ? OUT : 0, (f.written ? OUT : 0) + 1024).toString('hex'), have: h.subarray(f.written ? OUT : 0, (f.written ? OUT : 0) + 1024).toString('hex') }) + '\n');
      if (f.state === 'differ' && process.env.LANG_SHOW) console.error(f.group, f.fn, JSON.stringify(groups.find((g) => g.name === f.group).variants[+f.fn.slice(1)].params), w.subarray(0, 16).toString('hex'), h.subarray(0, 16).toString('hex'));
    }
    done2 += part.length; if (done2 % 2048 < 64) console.error(`${done2} of ${jobs.length} run here`);
  }
}
// ---- the table
const rows = new Map();
for (const f of forms) { const key = `${f.chapter}\t${f.builtin}`, r = rows.get(key) ?? new Map(); r.set(f.state, (r.get(f.state) ?? 0) + 1); if (f.ulp) r.set('ulp', Math.max(r.get('ulp') ?? 0, f.ulp)); rows.set(key, r); }
const GOOD = ['exact', 'close', 'bounded', 'translated'], total = new Map();
for (const r of rows.values()) for (const [s, n] of r) if (s !== 'ulp') total.set(s, (total.get(s) ?? 0) + n);
let tsv = `# ${execFileSync('sw_vers', ['-buildVersion'], { encoding: 'utf8' }).trim()}; chapter, builtin, forms by state\n`;
for (const [k, r] of [...rows].sort()) tsv += `${k}\t${[...r].sort().map(([s, n]) => `${s}=${n}`).join('\t')}\n`;
const file = path.join(here, 'table.tsv'), good = (text: string): Map<string, Record<string, number>> => new Map(text.split('\n').filter((l) => l && l[0] !== '#').map((l) => { const [c, b, ...s] = l.split('\t'); return [`${c}\t${b}`, Object.fromEntries(s.map((x) => { const i = x.lastIndexOf('='); return [x.slice(0, i), +x.slice(i + 1)]; }))]; }));
let bad = 0;
if (args.includes('--update')) fs.writeFileSync(file, tsv);
else if (fs.existsSync(file)) { const a = good(fs.readFileSync(file, 'utf8')), b = good(tsv); for (const [k, x] of b) { const y = a.get(k); if (!y) continue; const g = (o) => GOOD.reduce((n, s) => n + (o[s] ?? 0), 0); if (g(x) < g(y) || (x.exact ?? 0) + (x.close ?? 0) + (x.bounded ?? 0) < (y.exact ?? 0) + (y.close ?? 0) + (y.bounded ?? 0) || (x.differ ?? 0) > (y.differ ?? 0) || (y.ulp !== undefined && (x.ulp ?? 0) > y.ulp)) { bad++; console.log('WORSE', k, JSON.stringify(y), JSON.stringify(x)); } } }
for (const [s, n] of [...total].sort((a, b) => b[1] - a[1])) console.log(String(n).padStart(7), s);
if (!process.env.LANG_DIR) fs.rmSync(T, { recursive: true, force: true });
process.exit(bad ? 1 : 0);
