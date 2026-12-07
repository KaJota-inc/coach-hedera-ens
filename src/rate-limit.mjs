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

// Behind a proxy (Render), the last X-Forwarded-For hop is the address the proxy saw; earlier hops are
// client-supplied. Without a proxy the header is entirely client-supplied, so it is ignored.
export function clientIp(req, trustProxy) {
  if (trustProxy) {
    const last = String(req.headers["x-forwarded-for"] ?? "").split(",").map((s) => s.trim()).filter(Boolean).pop();
    if (last) return last;
  }
  return req.socket.remoteAddress ?? "unknown";
}
