// Pages Function for /build/<name> and (shared/[name].ts re-exports it) /build/shared/<name>: serves a file that build-site.sh split
// into parts because Cloudflare Pages caps each static file at 25 MiB
// (xnu.wasm is ~45 MiB). It reads build/<name>.parts.json and streams the
// parts, in order, as one response. site/_routes.json sends only the split
// files here; every other path is a plain static file.
// _headers does not apply to Functions' responses, so the cross-origin
// isolation headers are set here too (the page needs SharedArrayBuffer).
const ISOLATION = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
};

const withIsolation = (r) => {
  const out = new Response(r.body, r);
  for (const [k, v] of Object.entries(ISOLATION)) out.headers.set(k, v);
  return out;
};
const bareTag = (t) => t.trim().replace(/^W\//, '');

export async function onRequest(context) {
  const { request, env, params } = context;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD', ...ISOLATION } });
  }
  const name = String(params.name);
  const dir = new URL(request.url).pathname.replace(/[^/]*$/, '');   // /build/ or /build/shared/: the manifest and the parts are beside the file
  const manifestRes = await env.ASSETS.fetch(new URL(`${dir}${encodeURIComponent(name)}.parts.json`, request.url));
  if (!manifestRes.ok) return withIsolation(await context.next());   // not split: the static file
  const manifest = await manifestRes.json();

  const etag = `"${manifest.sha256.slice(0, 32)}"`;
  const headers = new Headers({
    ...ISOLATION,
    'Content-Type': manifest.type,
    'Cache-Control': 'public, max-age=0, must-revalidate',
    ETag: etag,
  });
  const inm = request.headers.get('If-None-Match');
  if (inm && inm.split(',').some((t) => bareTag(t) === etag || t.trim() === '*')) {
    return new Response(null, { status: 304, headers });
  }
  // FixedLengthStream (Workers) gives the response a Content-Length and lets
  // the runtime pipe the parts natively, without JavaScript touching the bytes.
  const fixed = typeof FixedLengthStream === 'function';
  const pipe = fixed ? new FixedLengthStream(manifest.size) : new TransformStream();
  if (!fixed) headers.set('Content-Length', String(manifest.size));
  if (request.method === 'HEAD') {
    headers.set('Content-Length', String(manifest.size));
    return new Response(null, { headers });
  }
  const done = (async () => {
    for (const part of manifest.parts) {
      const r = await env.ASSETS.fetch(new URL(`${dir}${encodeURIComponent(part.name)}`, request.url));
      if (!r.ok || !r.body) throw new Error(`${part.name}: HTTP ${r.status}`);
      await r.body.pipeTo(pipe.writable, { preventClose: true });
    }
    await pipe.writable.close();
  })().catch((e) => pipe.writable.abort(e).catch(() => {}));
  context.waitUntil(done);
  return new Response(pipe.readable, { headers });
}
