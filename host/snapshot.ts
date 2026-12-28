// What a saved machine needs beside its memory, on any host (Node: tools/xnu-node/snapshot.ts; the page later).
//
// Network: a resumed machine gets a new NetStack, so every TCP connection it had is gone. flowsOf(net) lists them when it is
// saved, resetFlows(net, flows) sends the guest a RST for each after the resume. A RST whose sequence number is not exactly
// the one the guest expects (frames still under way when it was saved) is answered with a challenge ACK (RFC 5961), which the
// new NetStack, knowing no such connection, answers with an exact RST. UDP flows and DNS queries: the guest's own timeouts.
const RST = 4, ACK = 16;

export function flowsOf(net) {
  if (!net?.tcp) return [];
  return [...net.tcp.values()].map((c) => ({ ip: c.ip, port: c.port, gport: c.gport, snd: c.sndNxt >>> 0, rcv: c.rcvNxt >>> 0 }));
}

export function resetFlows(net, flows) {
  for (const f of flows) {
    net.sendTcp({ ip: f.ip, port: f.port, gport: f.gport, rcvNxt: f.rcv, sndUna: f.snd, sendq: null }, RST | ACK, f.snd, 0, null, 0);
  }
  return flows.length;
}

// The first difference between two stamps (the hardware and the code a saved machine belongs to), or null.
// Everything is compared: a field only one of them has is a difference.
export function stampMismatch(saved, now) {
  if (!saved || !now) return 'no stamp';
  for (const k of new Set([...Object.keys(saved), ...Object.keys(now)])) {
    const a = JSON.stringify(saved[k]), b = JSON.stringify(now[k]);
    if (a !== b) return `${k}: saved ${a}, now ${b}`;
  }
  return null;
}

// libcorecrypto's per-process generator (every ccrng user, so also arc4random) reseeds itself from getentropy when 5 s of
// CLOCK_MONOTONIC, which counts sleep, have passed (ccrng_process_init: 5,000,000,000 ns, ccrng_schedule_timer_read). A resume
// moves that clock by the real time since the save (clock_wakeup_calendar), so a machine resumed this long after its save has
// every process's generator reseed at its next use; one resumed sooner waits.
export const RESEED_MS = 5500;
export const resumeWaitMs = (savedUtcNs: bigint, nowUtcNs: bigint) => Math.max(0, RESEED_MS - Number((nowUtcNs - savedUtcNs) / 1000000n));
