// A minimal Wisp v1 server (https://github.com/MercuryWorkshop/wisp-protocol)
// for the dev server (web/serve.ts, ws://.../wisp/): the browser's guest
// network (unkernel's NetStack + wispBackend) opens TCP and UDP streams
// through it to real sockets on this machine. Local development only: it
// connects anywhere this machine can reach.
//
// Wisp: binary WebSocket messages [type u8][stream id u32 LE][payload]:
//   0x01 CONNECT [stream type u8: 1 TCP, 2 UDP][port u16 LE][hostname]
//   0x02 DATA    bytes          0x03 CONTINUE [buffer remaining u32 LE]
//   0x04 CLOSE   [reason u8]    (0x02 voluntary, 0x03 network error, 0x42 unreachable)
// The server opens with CONTINUE on stream 0 (each TCP stream's packet credit)
// and sends CONTINUE again on a stream after the client has used half of it.
import crypto from 'node:crypto';
import net from 'node:net';
import dgram from 'node:dgram';

const CREDIT = 128;

// ---- WebSocket (RFC 6455), server side: just enough for binary messages ----
export function upgradeWebSocket(req, socket, onOpen) {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);
  let buf = Buffer.alloc(0), frag = [];
  const ws = {
    onmessage: null, onclose: null,
    send(data) {
      const len = data.length;
      const head = len < 126 ? Buffer.from([0x82, len]) : len < 65536 ? Buffer.from([0x82, 126, len >> 8, len & 255])
        : (() => { const h = Buffer.alloc(10); h[0] = 0x82; h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2); return h; })();
      socket.write(Buffer.concat([head, data]));
    },
    close() { try { socket.write(Buffer.from([0x88, 0])); } catch {} socket.end(); },
  };
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const fin = buf[0] & 0x80, op = buf[0] & 0x0f, masked = buf[1] & 0x80;
      let len = buf[1] & 0x7f, at = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); at = 10; }
      const mask = masked ? buf.subarray(at, at + 4) : null;
      if (masked) at += 4;
      if (buf.length < at + len) return;
      const payload = Buffer.from(buf.subarray(at, at + len));
      buf = buf.subarray(at + len);
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      if (op === 0x8) { ws.close(); return; }
      if (op === 0x9) { socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload])); continue; }
      if (op === 0xa) continue;
      frag.push(payload);
      if (fin) { const m = Buffer.concat(frag); frag = []; ws.onmessage?.(m); }
    }
  });
  socket.on('close', () => ws.onclose?.());
  socket.on('error', () => {});
  onOpen(ws);
}

// ---- Wisp ----
const packet = (type, id, payload = Buffer.alloc(0)) => {
  const p = Buffer.alloc(5 + payload.length);
  p[0] = type; p.writeUInt32LE(id, 1); payload.copy(p, 5);
  return p;
};
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };

export function wispSession(ws, log: (msg: string) => void = () => {}) {
  const streams = new Map();
  ws.send(packet(0x03, 0, u32(CREDIT)));
  const close = (id, reason) => {
    const st = streams.get(id);
    if (!st) return;
    streams.delete(id);
    try { st.sock.destroy?.(); st.sock.close?.(); } catch {}
    ws.send(packet(0x04, id, Buffer.from([reason])));
  };
  ws.onmessage = (m) => {
    if (m.length < 5) return;
    const type = m[0], id = m.readUInt32LE(1), p = m.subarray(5);
    if (type === 0x01) {
      const kind = p[0], port = p.readUInt16LE(1), host = p.subarray(3).toString();
      if (kind === 1) {
        const sock = net.connect({ host, port });
        const st = { sock, used: 0 };
        streams.set(id, st);
        sock.on('data', (d) => ws.send(packet(0x02, id, d)));
        sock.on('end', () => close(id, 0x02));
        sock.on('error', (e: NodeJS.ErrnoException) => { log(`wisp: ${host}:${port}: ${e.message}`); close(id, e.code === 'ENOTFOUND' || e.code === 'ECONNREFUSED' ? 0x42 : 0x03); });
      } else if (kind === 2) {
        const sock = dgram.createSocket(host.includes(':') ? 'udp6' : 'udp4');
        streams.set(id, { sock, udp: true, host, port });
        sock.on('message', (d) => ws.send(packet(0x02, id, d)));
        sock.on('error', () => close(id, 0x03));
      } else {
        ws.send(packet(0x04, id, Buffer.from([0x41])));
      }
    } else if (type === 0x02) {
      const st = streams.get(id);
      if (!st) return;
      if (st.udp) { st.sock.send(p, st.port, st.host); return; }
      st.sock.write(p);
      if (++st.used >= CREDIT / 2) { st.used = 0; ws.send(packet(0x03, id, u32(CREDIT))); }
    } else if (type === 0x04) {
      const st = streams.get(id);
      if (st) { streams.delete(id); try { st.sock.destroy?.(); st.sock.close?.(); } catch {} }
    }
  };
  ws.onclose = () => { for (const st of streams.values()) { try { st.sock.destroy?.(); st.sock.close?.(); } catch {} } streams.clear(); };
}
