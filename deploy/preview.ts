// Local preview of deploy/site as Cloudflare Pages serves it, without wrangler:
//   node deploy/preview.ts [--dir deploy/site] [--port 8788] [--wisp]
// Applies site/_headers (Pages' rules: every matching block applies, repeated
// values are joined, "! Name" detaches), site/_redirects (200 rewrites and
// redirects), and runs deploy/functions/ for the paths site/_routes.json
// includes, with env.ASSETS. --wisp: also ws://.../wisp/ through
// web/wisp-server.ts (Node sockets, UDP too), so ?net=1 works as with
// web/serve.ts. (`wrangler pages dev site` in deploy/ is the full emulator.)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const arg = (n, d) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
const dir = path.resolve(arg('--dir', path.join(HERE, 'site')));
const FUNCS = path.join(HERE, 'functions');
const port = Number(arg('--port', 8788));
const TYPES = { '.html': 'text/html; charset=utf-8', '.ts': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript', '.js': 'text/javascript', '.css': 'text/css',
  '.wasm': 'application/wasm', '.json': 'application/json', '.map': 'application/json', '.md': 'text/markdown',
  '.sh': 'application/x-sh', '.txt': 'text/plain', '.gz': 'application/gzip', '.diff': 'text/x-diff' };
const read = (f) => { try { return fs.readFileSync(path.join(dir, f), 'utf8'); } catch { return ''; } };
const lines = (t) => t.split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim() && !l.trim().startsWith('#'));

// Pages URL patterns: one splat (*), :placeholders
function compile(pattern) {
  const names = [];
  const re = pattern.split(/(\*|:[A-Za-z0-9_]+)/).filter(Boolean).map((t) => {
    if (t === '*') { names.push('splat'); return '(.*)'; }
    if (/^:[A-Za-z0-9_]+$/.test(t)) { names.push(t.slice(1)); return '([^/]+)'; }
    return t.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }).join('');
  const rx = new RegExp(`^${re}$`);
  return (p) => { const m = rx.exec(p); return m && Object.fromEntries(names.map((n, i) => [n, m[i + 1]])); };
}
const fill = (s, params) => s.replace(/:([A-Za-z0-9_]+)/g, (m, n) => params[n] ?? m);

const headerRules = [];
for (const l of lines(read('_headers'))) {
  if (!/^\s/.test(l)) { headerRules.push({ match: compile(l.trim()), set: [], detach: [] }); continue; }
  const r = headerRules.at(-1), t = l.trim();
  if (!r) continue;
  if (t.startsWith('!')) r.detach.push(t.slice(1).trim().toLowerCase());
  else r.set.push([t.slice(0, t.indexOf(':')).trim(), t.slice(t.indexOf(':') + 1).trim()]);
}
const redirects = lines(read('_redirects')).map((l) => {
  const [from, to, status = '302'] = l.trim().split(/\s+/);
  return { match: compile(from), to, status: Number(status) };
});
const routes = JSON.parse(read('_routes.json') || '{"include":[],"exclude":[]}');
const inRoutes = (p) => routes.include.some((g) => compile(g)(p)) && !routes.exclude.some((g) => compile(g)(p));

function customHeaders(p) {
  const out = new Map();
  for (const r of headerRules) {
    const params = r.match(p);
    if (!params) continue;
    for (const d of r.detach) out.delete(d);
    for (const [k, v] of r.set) {
      const e = out.get(k.toLowerCase()) || [k, []];
      e[1].push(fill(v, params));
      out.set(k.toLowerCase(), e);
    }
  }
  return out;
}

function staticResponse(pathname, method) {
  let p = pathname;
  for (const r of redirects) {
    const params = r.match(pathname);
    if (!params) continue;
    if (r.status !== 200) return new Response(null, { status: r.status, headers: { Location: fill(r.to, params) } });
    p = fill(r.to, params);
    break;
  }
  let file = path.join(dir, decodeURIComponent(p));
  if (!file.startsWith(dir)) return new Response('forbidden\n', { status: 403 });
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  if (!fs.existsSync(file) && fs.existsSync(file + '.html')) file += '.html';
  if (!fs.existsSync(file) || !fs.statSync(file).isFile() || path.basename(file).startsWith('_')) {
    return new Response('not found\n', { status: 404 });
  }
  const st = fs.statSync(file);
  const h = new Headers({ 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Content-Length': String(st.size),
    'Cache-Control': 'public, max-age=0, must-revalidate' });
  for (const [k, vals] of customHeaders(pathname).values()) h.set(k, vals.join(', '));   // _headers override defaults
  return new Response(method === 'HEAD' ? null : Readable.toWeb(fs.createReadStream(file)), { headers: h });
}

// functions/a/b.ts|js, functions/a/[x].ts|js, functions/a/b/index.ts|js (one level of [param] per segment)
function findFunction(p) {
  const segs = p.split('/').filter(Boolean), params = {};
  let d = FUNCS;
  for (const [i, s] of segs.entries()) {
    const entries = fs.existsSync(d) ? fs.readdirSync(d) : [];
    if (i === segs.length - 1) {
      for (const ext of ['.ts', '.js']) {
        if (entries.includes(`${s}${ext}`)) return { file: path.join(d, `${s}${ext}`), params };
        if (fs.existsSync(path.join(d, s, `index${ext}`))) return { file: path.join(d, s, `index${ext}`), params };
      }
      const dyn = entries.find((e) => /^\[[^[\]]+\]\.(ts|js)$/.test(e));
      return dyn ? { file: path.join(d, dyn), params: { ...params, [dyn.slice(1, -4)]: s } } : null;
    }
    if (entries.includes(s)) { d = path.join(d, s); continue; }
    const dyn = entries.find((e) => /^\[[^[\]]+\]$/.test(e));
    if (!dyn) return null;
    params[dyn.slice(1, -1)] = s;
    d = path.join(d, dyn);
  }
  return null;
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, `http://localhost:${port}`);
    const fn = inRoutes(u.pathname) && findFunction(u.pathname);
    let r;
    if (fn) {
      const mod = await import(pathToFileURL(fn.file).href);
      const handler = mod[`onRequest${req.method[0]}${req.method.slice(1).toLowerCase()}`] || mod.onRequest;
      const headers = new Headers();
      for (const k of ['if-none-match', 'range', 'accept-encoding']) if (req.headers[k]) headers.set(k, String(req.headers[k]));
      r = await handler({
        request: new Request(u, { method: req.method, headers }), params: fn.params, data: {}, functionPath: u.pathname,
        env: { ASSETS: { fetch: async (x) => staticResponse(new URL(x.url ?? x).pathname, 'GET') } },
        waitUntil: () => {}, next: async () => staticResponse(u.pathname, req.method),
      });
    } else {
      r = staticResponse(u.pathname, req.method);
    }
    res.writeHead(r.status, Object.fromEntries(r.headers));
    if (r.body && req.method !== 'HEAD') Readable.fromWeb(r.body).pipe(res);
    else res.end();
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'text/plain' }).end(String(e && e.stack || e));
  }
});
if (process.argv.includes('--wisp')) {
  const { upgradeWebSocket, wispSession } = await import('../web/wisp-server.ts');
  server.on('upgrade', (req, socket) => {
    if (new URL(req.url, 'http://x').pathname !== '/wisp/') { socket.destroy(); return; }
    upgradeWebSocket(req, socket, (ws) => wispSession(ws, (m: any) => console.log(m)));
  });
}
server.listen(port, '127.0.0.1', () => console.log(`preview: http://localhost:${port}/ (${dir})`));
