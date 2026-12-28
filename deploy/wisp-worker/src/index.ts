// A Wisp v1 proxy (https://github.com/MercuryWorkshop/wisp-protocol) on
// Cloudflare Workers for the xnu-wasm page's guest network: the protocol of
// web/wisp-server.ts (the Node dev server) over a WebSocket at /wisp/, with
// TCP streams opened by the Workers TCP socket API (cloudflare:sockets).
//
// Wisp: binary WebSocket messages [type u8][stream id u32 LE][payload]:
//   0x01 CONNECT [stream type u8: 1 TCP, 2 UDP][port u16 LE][hostname]
//   0x02 DATA    bytes          0x03 CONTINUE [buffer remaining u32 LE]
//   0x04 CLOSE   [reason u8]
// The server opens with CONTINUE on stream 0 (each TCP stream's packet credit).
//
// Differences from web/wisp-server.ts:
// - No UDP: Workers cannot open UDP sockets, so a UDP CONNECT gets CLOSE 0x48
//   (blocked by the proxy). The page's network stack answers the guest's DNS
//   itself (an A query to 10.0.2.3 gets a placeholder address in 198.18.0.0/15;
//   the CONNECT then carries the hostname, which connect() resolves here), so
//   names still resolve. Other UDP does not work: NTP, QUIC, `dig @server`.
// - Flow control is real: CONTINUE goes out as upstream writes drain, so a
//   slow destination slows the client instead of filling this Worker's memory.
// - Abuse limits: no private, loopback, link-local, CGNAT, multicast or
//   reserved destinations, no single-label or numeric-form hostnames, no SMTP
//   ports; per connection, caps on open streams, new streams per minute and
//   download rate; per client IP, Workers rate limits (wrangler.jsonc); an
//   Origin allowlist.
// The platform adds its own limits: connect() refuses Cloudflare's IP ranges
// (so sites behind Cloudflare cannot be reached through this proxy), private
// addresses and port 25.
import { connect } from 'cloudflare:sockets';

const T_CONNECT = 0x01, T_DATA = 0x02, T_CONTINUE = 0x03, T_CLOSE = 0x04;
const R = { VOLUNTARY: 0x02, NETWORK: 0x03, INVALID: 0x41, UNREACHABLE: 0x42, TIMEOUT: 0x43,
  REFUSED: 0x44, BLOCKED: 0x48, THROTTLED: 0x49 };
const SESSION_PENDING_MAX = 16 << 20;   // upload bytes buffered per connection before it is cut off

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/wisp/' && url.pathname !== '/wisp') {
      const home = url.pathname === '/';
      return new Response(home ? 'xnu-wasm Wisp proxy: open a WebSocket to /wisp/\n' : 'not found\n',
        { status: home ? 200 : 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
      return new Response('expected a WebSocket upgrade\n', { status: 426, headers: { Upgrade: 'websocket' } });
    }
    const cfg = config(env);
    if (!originAllowed(request.headers.get('Origin'), cfg.origins)) return new Response('origin not allowed\n', { status: 403 });
    const ip = request.headers.get('CF-Connecting-IP') || '';
    if (!(await allowedBy(env.SESSION_LIMITER, ip))) return new Response('too many connections, try again in a minute\n', { status: 429 });

    const [client, server] = Object.values(new WebSocketPair());
    server.binaryType = 'arraybuffer';   // the default is "blob" from compatibility date 2026-03-17
    server.accept();
    session(server, cfg, env, ip);
    return new Response(null, { status: 101, webSocket: client });
  },
};

function config(env) {
  const num = (k, d) => { const v = env[k]; return v === undefined || v === '' || !Number.isFinite(Number(v)) ? d : Number(v); };
  const ports = (v) => new Set(String(v || '').split(',').map((s) => Number(s.trim())).filter((n) => n > 0 && n < 65536));
  const origins = String(env.ALLOWED_ORIGINS ?? '*').split(',').map((s) => s.trim()).filter(Boolean);
  return {
    origins: origins.includes('*') ? null : origins,
    maxStreams: num('MAX_STREAMS', 32),
    newPerMinute: num('NEW_STREAMS_PER_MINUTE', 240),
    buffer: Math.max(2, num('STREAM_BUFFER', 32)),
    connectTimeoutMs: num('CONNECT_TIMEOUT_SECONDS', 15) * 1000,
    downBytesPerSecond: num('DOWNLOAD_MBIT_PER_SECOND', 32) * 125000,
    keepaliveMs: num('KEEPALIVE_SECONDS', 30) * 1000,
    blockedPorts: ports(env.BLOCKED_PORTS ?? '25,465,587,2525'),
    allowedPorts: env.ALLOWED_PORTS ? ports(env.ALLOWED_PORTS) : null,
  };
}

// "https://a.example" exactly, or "https://*.example": any subdomain of it.
function originAllowed(origin, list) {
  if (!list) return true;
  if (!origin) return false;
  return list.some((p) => {
    const star = p.indexOf('*');
    if (star < 0) return p === origin;
    const pre = p.slice(0, star), post = p.slice(star + 1);
    if (origin.length <= pre.length + post.length || !origin.startsWith(pre) || !origin.endsWith(post)) return false;
    return /^[a-z0-9-]+(\.[a-z0-9-]+)*$/i.test(origin.slice(pre.length, origin.length - post.length));
  });
}

// A missing (or failing) rate limiter never blocks.
async function allowedBy(limiter, key) {
  if (!limiter) return true;
  try { return (await limiter.limit({ key: key || 'unknown' })).success; } catch { return true; }
}

// ---- destinations ----
const BLOCKED_SUFFIXES = ['localhost', 'localdomain', 'local', 'internal', 'intranet', 'lan', 'home', 'corp', 'home.arpa'];
const LABELS = /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?)+$/;

function ipv4Public([a, b, c]) {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;      // this net, private, loopback, multicast, reserved
  if (a === 100 && b >= 64 && b < 128) return false;                    // CGNAT
  if (a === 169 && b === 254) return false;                             // link-local (cloud metadata)
  if (a === 172 && b >= 16 && b < 32) return false;
  if (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) return false;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;   // benchmarking (the page's placeholders), TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

function ipv6Public(h) {   // global unicast only, without the ranges that embed IPv4 or are documentation
  if (!/^[0-9a-f:.]+$/.test(h) || !h.includes(':')) return false;
  const [x, y] = h.split(':').map((s) => (s ? parseInt(s, 16) : 0));
  if (x < 0x2000 || x > 0x3fff) return false;
  if (x === 0x2001 && (y === 0 || y === 0x0db8)) return false;           // Teredo, documentation
  return x !== 0x2002;                                                   // 6to4
}

const bareHost = (host) => host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '');

// 0 when the proxy will connect there, else the CLOSE reason.
function destinationVerdict(host, port, cfg) {
  if (!port) return R.INVALID;
  if (cfg.blockedPorts.has(port) || (cfg.allowedPorts && !cfg.allowedPorts.has(port))) return R.BLOCKED;
  const h = bareHost(host);
  if (!h || h.length > 253) return R.INVALID;
  if (h.includes(':')) return ipv6Public(h) ? 0 : R.BLOCKED;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
    const q = h.split('.').map(Number);
    if (q.some((n) => n > 255)) return R.INVALID;
    return ipv4Public(q) ? 0 : R.BLOCKED;
  }
  if (!LABELS.test(h)) return /^[a-z0-9_-]+$/.test(h) ? R.BLOCKED : R.INVALID;   // single-label, or not a hostname
  if (!/^[a-z]/.test(h.slice(h.lastIndexOf('.') + 1))) return R.BLOCKED;   // numeric forms: 2130706433, 0x7f.1
  if (BLOCKED_SUFFIXES.some((s) => h === s || h.endsWith('.' + s))) return R.BLOCKED;
  return 0;
}

// connect() errors, by message, to Wisp reasons
function reasonFor(e) {
  if (e && e.wispReason) return e.wispReason;
  const m = String((e && e.message) || e);
  if (/prohibited|cannot connect to the specified address|loop detected|not allowed/i.test(m)) return R.BLOCKED;
  if (/refused/i.test(m)) return R.REFUSED;
  if (/timed? ?out|timeout/i.test(m)) return R.TIMEOUT;
  if (/dns|resolve|lookup|not known|nodename|no such host|not found/i.test(m)) return R.UNREACHABLE;
  return R.NETWORK;
}

// ---- helpers ----
const u32 = (n) => Uint8Array.of(n, n >>> 8, n >>> 16, n >>> 24);
function packet(type, id, payload) {
  const n = payload ? payload.byteLength : 0;
  const b = new Uint8Array(5 + n);
  b[0] = type; b[1] = id; b[2] = id >>> 8; b[3] = id >>> 16; b[4] = id >>> 24;
  if (n) b.set(payload, 5);
  return b;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withReason = (reason, message) => Object.assign(new Error(message), { wispReason: reason });
function timeout(p, ms, message) {
  let t;
  return Promise.race([p, new Promise((_, reject) => { t = setTimeout(() => reject(withReason(R.TIMEOUT, message)), ms); })])
    .finally(() => clearTimeout(t));
}

// A token bucket. take() may run into debt (a chunk larger than the burst still
// goes, the next one waits), so it never deadlocks on a big read.
class Bucket {
  rate: number;
  burst: number;
  tokens: number;
  at: number;
  constructor(rate: number, burst: number) { this.rate = rate; this.burst = burst; this.tokens = burst; this.at = Date.now(); }
  refill() {
    const now = Date.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1000) * this.rate);
    this.at = now;
  }
  tryTake() { this.refill(); if (this.tokens < 1) return false; this.tokens -= 1; return true; }
  async take(n) {
    if (!this.rate) return;
    for (;;) {
      this.refill();
      if (this.tokens > 0) { this.tokens -= n; return; }
      await sleep(Math.min(1000, Math.ceil((-this.tokens / this.rate) * 1000) + 1));
    }
  }
}

// ---- one WebSocket: a Wisp session ----
function session(ws, cfg, env, ip) {
  const streams = new Map();
  const newStreams = new Bucket(cfg.newPerMinute / 60, Math.max(1, cfg.newPerMinute / 4));
  // Workers' WebSocket has no bufferedAmount: what this Worker sends a slow
  // client queues in its memory. A rate cap bounds how fast it can grow; the
  // upstream socket then waits unread, and TCP slows the destination.
  const download = new Bucket(cfg.downBytesPerSecond, cfg.downBytesPerSecond);
  const stats = { t0: Date.now(), streams: 0, refused: 0, up: 0, down: 0 };
  let open = true, pendingBytes = 0, keepalive = null;

  const send = (type, id, payload) => {
    if (!open) return;
    try { ws.send(packet(type, id, payload)); } catch { shutdown(); }
  };
  const refuse = (id, reason) => { stats.refused++; send(T_CLOSE, id, Uint8Array.of(reason)); };

  // reason: the CLOSE to send the client, or 0 when the client closed the stream
  function end(st, reason) {
    if (st.done) return;
    st.done = true;
    streams.delete(st.id);
    pendingBytes -= st.pendingBytes;
    if (st.socket) { try { st.socket.close().catch(() => {}); } catch {} }
    if (reason) send(T_CLOSE, st.id, Uint8Array.of(reason));
  }
  const fail = (st, e) => end(st, reasonFor(e));

  function openStream(id, p) {
    if (id === 0 || streams.has(id)) return;   // stream 0 is the protocol's; a reused id is ignored
    if (p.length < 3) return refuse(id, R.INVALID);
    const kind = p[0], port = p[1] | (p[2] << 8), host = new TextDecoder().decode(p.subarray(3));
    if (kind === 2) return refuse(id, R.BLOCKED);          // UDP: no UDP sockets on Workers
    if (kind !== 1) return refuse(id, R.INVALID);
    const verdict = destinationVerdict(host, port, cfg);
    if (verdict) return refuse(id, verdict);
    if (streams.size >= cfg.maxStreams || !newStreams.tryTake()) return refuse(id, R.THROTTLED);

    const st = { id, socket: null, writer: null, chain: null, pending: 0, pendingBytes: 0, recv: 0, done: false };
    streams.set(id, st);
    stats.streams++;
    // DATA may follow CONNECT at once: writes chain behind the connect
    st.chain = (async () => {
      if (!(await allowedBy(env.STREAM_LIMITER, ip))) throw withReason(R.THROTTLED, 'stream rate limit');
      if (st.done) return;
      st.socket = connect({ hostname: bareHost(host), port }, { allowHalfOpen: false });
      await timeout(st.socket.opened, cfg.connectTimeoutMs, 'connect timed out');
      if (st.done) return;
      st.writer = st.socket.writable.getWriter();
      pump(st, st.socket.readable);
    })();
    st.chain.catch((e) => fail(st, e));
  }

  // client -> destination, with credit returned as writes complete
  function data(id, p) {
    const st = streams.get(id);
    if (!st) return;
    st.recv++; st.pending++; st.pendingBytes += p.length; pendingBytes += p.length; stats.up += p.length;
    // a client that ignores its credit is cut off rather than buffered
    if (st.pending > 2 * cfg.buffer || pendingBytes > SESSION_PENDING_MAX) return end(st, R.THROTTLED);
    st.chain = st.chain.then(async () => {
      if (st.done) return;
      await st.writer.write(p);
      if (st.done) return;
      st.pending--; st.pendingBytes -= p.length; pendingBytes -= p.length;
      if (st.recv >= cfg.buffer / 2 && st.pending <= cfg.buffer / 2) {
        st.recv = 0;
        send(T_CONTINUE, st.id, u32(cfg.buffer - st.pending));
      }
    });
    st.chain.catch((e) => fail(st, e));
  }

  // destination -> client
  async function pump(st, readable) {
    const reader = readable.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done || st.done) break;
        stats.down += value.byteLength;
        await download.take(value.byteLength);
        if (st.done) break;
        send(T_DATA, st.id, value);
      }
      end(st, R.VOLUNTARY);
    } catch (e) {
      fail(st, e);
    } finally {
      try { reader.releaseLock(); } catch {}
    }
  }

  function shutdown() {
    if (!open) return;
    open = false;
    if (keepalive) clearInterval(keepalive);
    for (const st of [...streams.values()]) end(st, 0);
    try { ws.close(1000, 'bye'); } catch {}
    // counts only: no destinations, no addresses
    console.log(JSON.stringify({ wisp: 'session end', seconds: Math.round((Date.now() - stats.t0) / 1000),
      streams: stats.streams, refused: stats.refused, upBytes: stats.up, downBytes: stats.down }));
  }

  ws.addEventListener('message', (ev) => {
    if (typeof ev.data === 'string') return;
    const m = new Uint8Array(ev.data);
    if (m.length < 5) return;
    const type = m[0], id = (m[1] | (m[2] << 8) | (m[3] << 16) | (m[4] << 24)) >>> 0, p = m.subarray(5);
    if (type === T_CONNECT) openStream(id, p);
    else if (type === T_DATA) data(id, p);
    else if (type === T_CLOSE) { const st = streams.get(id); if (st) end(st, 0); }
  });
  ws.addEventListener('close', shutdown);
  ws.addEventListener('error', shutdown);

  send(T_CONTINUE, 0, u32(cfg.buffer));
  // An idle WebSocket may be closed by the network in between; a CONTINUE on
  // stream 0 keeps it busy (the page's client ignores packets for unknown
  // streams, and stream 0 is never a data stream).
  if (open && cfg.keepaliveMs) keepalive = setInterval(() => send(T_CONTINUE, 0, u32(cfg.buffer)), cfg.keepaliveMs);
}
