// What the paying agent does with a non-200 answer to a payment proof, once it has already paid.
// Works with servers that send `retryable` (this repo since PR #1) and with older ones that do not
// (e.g. 0002891, still live on the hub): their 402 bodies carry only `error`, and their 429 has no flag.
// Giving up on a retryable answer abandons a payment that has already been made, so when in doubt, retry.
// Old messages that mean "try again": mirror lag (a 404, or an empty record list), a concurrent redemption, and a busy or failing mirror node
// ("mirror node error 503", "could not fetch payer key (429)"), which the old server reported as final.
const LEGACY_RETRYABLE = /not found|in progress|no transaction in mirror node response|mirror node error (?:5\d\d|429)\b|could not fetch payer key \((?:5\d\d|429)\)/i;

export function retryDecision(status, body, retryAfterHeader) {
  if (status === 429) return { retry: true, waitS: Math.min(60, Number(retryAfterHeader) || 10) };
  if (status >= 500) return { retry: true, waitS: 2 };
  const retryable = typeof body?.retryable === "boolean"
    ? body.retryable
    : LEGACY_RETRYABLE.test(String(body?.error ?? ""));
  return retryable ? { retry: true, waitS: 2 } : { retry: false };
}
