// At most one load per `ttlMs`, however many clients ask: concurrent callers share the in-flight load,
// and failures are cached too. Public pages must not be a lever for getting this server's IP rate-limited
// by the mirror node, which would stall payment verification.
export function coalesced(load, { ttlMs, now = Date.now }) {
  let cache = { at: -Infinity, result: null };
  let inFlight = null;
  return async function get() {
    if (now() - cache.at >= ttlMs) {
      inFlight ??= Promise.resolve()
        .then(load)
        .then((body) => ({ body }), (error) => ({ error }))
        .then((result) => { cache = { at: now(), result }; inFlight = null; return result; });
      await inFlight;
    }
    if (cache.result.error) throw cache.result.error;
    return cache.result.body;
  };
}
