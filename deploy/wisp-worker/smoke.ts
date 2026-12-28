// Smoke test for the Wisp Worker (Node 22+, no dependencies):
//   node smoke.ts [ws://localhost:8787/wisp/] [--origin https://xnu-wasm.pages.dev]
// The handshake (CONTINUE on stream 0), one TCP stream (HTTP HEAD to
// github.com:80, which must answer; not example.com: it is behind Cloudflare,
// which a deployed Worker cannot connect to), and the refusals: UDP,
// loopback, private, cloud metadata, localhost, a numeric hostname, port 25.
const args = process.argv.slice(2);
const url = args.find((a) => /^wss?:\/\//.test(a)) || 'ws://localhost:8787/wisp/';
const oi = args.indexOf('--origin');
const origin = oi >= 0 ? args[oi + 1] : undefined;

const BLOCKED = 0x48, VOLUNTARY = 0x02;
const cases = [
  { name: 'TCP github.com:80, HTTP HEAD', kind: 1, host: 'github.com', port: 80,
    send: 'HEAD / HTTP/1.1\r\nHost: github.com\r\nConnection: close\r\n\r\n', data: /^HTTP\/1\.[01] \d{3}/ },
  { name: 'UDP 8.8.8.8:53', kind: 2, host: '8.8.8.8', port: 53, close: BLOCKED },
  { name: 'loopback 127.0.0.1:8787', kind: 1, host: '127.0.0.1', port: 8787, close: BLOCKED },
  { name: 'private 10.0.0.1:80', kind: 1, host: '10.0.0.1', port: 80, close: BLOCKED },
  { name: 'metadata 169.254.169.254:80', kind: 1, host: '169.254.169.254', port: 80, close: BLOCKED },
  { name: 'localhost:22', kind: 1, host: 'localhost', port: 22, close: BLOCKED },
  { name: 'numeric 2130706433:80', kind: 1, host: '2130706433', port: 80, close: BLOCKED },
  { name: 'SMTP github.com:25', kind: 1, host: 'github.com', port: 25, close: BLOCKED },
];

const packet = (type, id, payload = new Uint8Array(0)) => {
  const b = new Uint8Array(5 + payload.length);
  b[0] = type; new DataView(b.buffer).setUint32(1, id, true); b.set(payload, 5);
  return b;
};
const results = new Map();
const finish = () => {
  let ok = true;
  cases.forEach((c, i) => {
    const r = results.get(i + 1) ?? 'no answer';
    const pass = r.startsWith('ok');
    ok &&= pass;
    console.log(`${pass ? 'ok  ' : 'FAIL'} ${c.name}: ${r.replace(/^ok: /, '')}`);
  });
  process.exit(ok ? 0 : 1);
};

const ws = new WebSocket(url, (origin ? { headers: { Origin: origin } } : undefined) as any);
ws.binaryType = 'arraybuffer';
const timer = setTimeout(() => { console.log('timed out'); finish(); }, 20000);
let started = false;
ws.onerror = (e: any) => { console.log(`websocket error: ${e.message || e.type}`); clearTimeout(timer); process.exit(1); };
ws.onclose = (e) => { if (!started) { console.log(`closed before the handshake (${e.code})`); process.exit(1); } };
ws.onmessage = ({ data }) => {
  const m = new Uint8Array(data), dv = new DataView(data);
  const type = m[0], id = dv.getUint32(1, true);
  if (!started) {
    if (type !== 0x03 || id !== 0) { console.log('no CONTINUE handshake'); process.exit(1); }
    started = true;
    console.log(`${url}: handshake, buffer ${dv.getUint32(5, true)} packets`);
    cases.forEach((c, i) => {
      const host = new TextEncoder().encode(c.host), req = new Uint8Array(3 + host.length);
      req[0] = c.kind; req[1] = c.port & 255; req[2] = c.port >> 8; req.set(host, 3);
      ws.send(packet(0x01, i + 1, req));
      if (c.send) ws.send(packet(0x02, i + 1, new TextEncoder().encode(c.send)));
    });
    return;
  }
  const c = cases[id - 1];
  if (!c || results.has(id)) return;
  const hex = (r) => `0x${r.toString(16)}`;
  if (type === 0x02 && c.data) {
    const line = new TextDecoder().decode(m.subarray(5)).split('\r\n')[0];
    results.set(id, c.data.test(line) ? `ok: ${line}` : `unexpected data: ${line}`);
  } else if (type === 0x04) {
    const reason = m[5];
    if (c.close !== undefined) results.set(id, reason === c.close ? `ok: CLOSE ${hex(reason)}` : `CLOSE ${hex(reason)}, wanted ${hex(c.close)}`);
    else results.set(id, `CLOSE ${hex(reason)} before any data${reason === VOLUNTARY ? '' : ' (an error)'}`);
  }
  if (results.size === cases.length) { clearTimeout(timer); finish(); }
};
