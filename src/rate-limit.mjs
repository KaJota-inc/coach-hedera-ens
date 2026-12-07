import { isIP } from "node:net";

// Fixed-window limit on payment proofs per client IP: each proof costs two mirror-node lookups.
export function createRateLimiter({ perMinute }) {
  const hits = new Map(); // ip -> { window, n }
  return function allow(ip, nowS) {
    const window = Math.floor(nowS / 60);
    if (hits.size > 10_000) {
      for (const [k, v] of hits) if (v.window !== window) hits.delete(k);
      if (hits.size > 10_000) hits.clear(); // bounded memory even under spoofed addresses
    }
    const e = hits.get(ip);
    if (!e || e.window !== window) { hits.set(ip, { window, n: 1 }); return true; }
    return ++e.n <= perMinute;
  };
}

// The rate-limit key. Without a proxy, X-Forwarded-For is entirely client-supplied, so it is ignored.
// Behind proxies (TRUST_PROXY=1: Render, then the hub's Caddy), use the RIGHTMOST PUBLIC address. Proxies
// append, so entries a client injects sit to the left of the one the edge proxy recorded, and private hops
// to its right are our own proxies. Taking the last hop blindly would put every client in one bucket.
const PRIVATE_IP = /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|169\.254\.|::1$|f[cd][0-9a-f]{2}:|fe80:|::ffff:(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.))/i;

export function pickClientIp(forwardedFor, remoteAddress) {
  const hops = String(forwardedFor ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  for (let i = hops.length - 1; i >= 0; i--) if (isIP(hops[i]) && !PRIVATE_IP.test(hops[i])) return hops[i]; // junk tokens are skipped
  return remoteAddress;
}

export function clientIp(req, trustProxy) {
  const remote = req.socket.remoteAddress ?? "unknown";
  return trustProxy ? pickClientIp(req.headers["x-forwarded-for"], remote) : remote;
}
