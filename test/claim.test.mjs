// The claim path: wallets (HashPack, a phone wallet scanning a QR) can pay but cannot sign an arbitrary
// message, so the 402 terms carry a private claimToken that redeems the payment made with that quote's memo.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createNonces, createPayments } from "../src/payments.mjs";
import { createReplayStore } from "../src/replay-store.mjs";
import { NOW, PAYEE, PRICE, SECRET, memoB64, quietLog, stubMirror, testConfig, tmpFile, txRecord } from "./helpers.mjs";

function verifier({ at = NOW + 10, config = testConfig() } = {}) {
  const store = createReplayStore(tmpFile(), { log: quietLog });
  let mirror = stubMirror();
  const payments = createPayments({ config, store, fetch: (...a) => mirror(...a), now: () => at });
  return {
    store,
    quote: () => payments.requirements("/api/coach").accepts[0].extra,
    verify: (p, m = stubMirror()) => { mirror = m; return payments.verify(p); },
  };
}
// A quote, and a mirror that serves a payment made with that quote's memo.
function paidQuote(v, record = {}) {
  const q = v.quote();
  return { q, mirror: stubMirror({ records: [txRecord({ memo: memoB64(q.memo), ...record })] }) };
}

describe("claim path: 402 terms", () => {
  it("carry a 32-hex claimToken that is not derivable from the public memo", () => {
    const q = verifier().quote();
    assert.match(q.claimToken, /^[0-9a-f]{32}$/);
    assert.ok(!q.memo.includes(q.claimToken));
  });
  it("derive the token with its own domain label, so it is never the MAC of any other string Coach signs", async () => {
    const { createHmac } = await import("node:crypto");
    const q = verifier().quote();
    assert.equal(q.claimToken, createHmac("sha256", SECRET).update(`claim:${PAYEE}:${q.nonce}`).digest("hex").slice(0, 32));
  });
  it("give every quote its own nonce and token, even within the same second", () => {
    const v = verifier();
    const quotes = Array.from({ length: 50 }, () => v.quote());
    assert.equal(new Set(quotes.map((q) => q.nonce)).size, 50);
    assert.equal(new Set(quotes.map((q) => q.claimToken)).size, 50);
  });
});

describe("claim path: redemption", () => {
  it("serves the payment made with the quote's memo, once", async () => {
    const v = verifier();
    const { q, mirror } = paidQuote(v);
    const r = await v.verify({ txId: "0.0.9-1-100", claim: q.claimToken }, mirror);
    assert.equal(r.ok, true, r.reason);
    assert.deepEqual([r.paid, r.payer], [PRICE, "0.0.9"]);
    const again = stubMirror();
    assert.equal((await v.verify({ txId: "0.0.9-1-100", claim: q.claimToken }, again)).code, "already_used");
    assert.equal(again.calls.length, 0, "a known replay costs no mirror lookups");
  });
  it("accepts the token in upper case", async () => {
    const v = verifier();
    const { q, mirror } = paidQuote(v);
    assert.equal((await v.verify({ txId: "0.0.9-1-101", claim: q.claimToken.toUpperCase() }, mirror)).ok, true);
  });
  it("rejects a malformed token without calling the mirror node", async () => {
    for (const claim of ["", "xyz", "0".repeat(31), "0".repeat(33), "g".repeat(32)]) {
      const m = stubMirror();
      const r = await verifier().verify({ txId: "0.0.9-1-102", claim }, m);
      if (claim === "") { assert.equal(r.code, "malformed_signature"); continue; } // empty claim: no claim given
      assert.equal(r.code, "malformed_claim", claim);
      assert.equal(m.calls.length, 0);
    }
  });
});

describe("claim path: only the quote's requester can redeem (front-running)", () => {
  it("rejects a token from another quote, even one issued in the same second", async () => {
    const v = verifier();
    const { mirror } = paidQuote(v);   // the victim's quote and payment
    const attackers = v.quote();       // the attacker's own quote, same second
    const r = await v.verify({ txId: "0.0.9-1-110", claim: attackers.claimToken }, mirror);
    assert.equal(r.code, "bad_claim");
  });
  it("rejects a token minted with another secret, or for another payee", async () => {
    const v = verifier();
    const { q, mirror } = paidQuote(v);
    for (const n of [createNonces({ secret: "another-secret-0123", payee: PAYEE, ttlS: 600 }),
      createNonces({ secret: SECRET, payee: "0.0.6006", ttlS: 600 })]) {
      assert.equal((await v.verify({ txId: "0.0.9-1-111", claim: n.claimFor(q.nonce) }, mirror)).code, "bad_claim");
    }
  });
  it("rejects a claim on a payment whose memo carries no Coach nonce", async () => {
    const v = verifier();
    const q = v.quote();
    for (const memo of [memoB64("hello"), null]) {
      const r = await v.verify({ txId: "0.0.9-1-112", claim: q.claimToken }, stubMirror({ records: [txRecord({ memo })] }));
      assert.equal(r.code, "bad_claim");
    }
  });
  it("does not let a bogus claim in flight block the real payer", async () => {
    const v = verifier();
    const { q } = paidQuote(v);
    const slow = stubMirror({ delay: 30, records: [txRecord({ memo: memoB64(q.memo) })] });
    const [attacker, payer] = await Promise.all([
      v.verify({ txId: "0.0.9-1-113", claim: v.quote().claimToken }, slow),
      v.verify({ txId: "0.0.9-1-113", claim: q.claimToken }, slow),
    ]);
    assert.equal(attacker.code, "bad_claim");
    assert.equal(payer.ok, true, payer.reason);
  });
  it("accepts exactly one of several concurrent claims", async () => {
    const v = verifier();
    const q = v.quote();
    const slow = stubMirror({ delay: 30, records: [txRecord({ memo: memoB64(q.memo) })] });
    const results = await Promise.all([1, 2, 3, 4].map(() => v.verify({ txId: "0.0.9-1-114", claim: q.claimToken }, slow)));
    assert.equal(results.filter((r) => r.ok).length, 1);
  });
  it("prefers the signature path when both headers are sent", async () => {
    const v = verifier();
    const { q, mirror } = paidQuote(v);
    const r = await v.verify({ txId: "0.0.9-1-115", claim: q.claimToken, signature: "00".repeat(64) }, mirror);
    assert.equal(r.code, "bad_signature");
  });
});

describe("claim path: every other guard still applies", () => {
  // Quoted at NOW+10, verified at `at` (the nonce is stateless, so any verifier with the secret can judge it).
  const claimWith = async (record, at = NOW + 10) => {
    const { q, mirror } = paidQuote(verifier(), record);
    return verifier({ at }).verify({ txId: "0.0.9-1-120", claim: q.claimToken }, mirror);
  };
  it("underpaid, failed, wrong payee", async () => {
    assert.equal((await claimWith({ amount: PRICE - 1 })).code, "underpaid");
    assert.equal((await claimWith({ result: "INSUFFICIENT_PAYER_BALANCE" })).code, "tx_failed");
    assert.equal((await claimWith({ to: "0.0.7007" })).code, "underpaid");
  });
  it("quote expired at consensus time, payment too old", async () => {
    assert.equal((await claimWith({ ts: NOW + 10 + 700 }, NOW + 10 + 710)).code, "bad_nonce");
    assert.equal((await claimWith({}, NOW + 5 + 1801)).code, "too_old");
  });
  it("mirror lag is retryable and leaves the payment redeemable", async () => {
    const v = verifier();
    const { q, mirror } = paidQuote(v);
    const early = await v.verify({ txId: "0.0.9-1-121", claim: q.claimToken }, stubMirror({ records: null }));
    assert.deepEqual([early.code, early.retryable], ["not_found", true]);
    assert.equal((await v.verify({ txId: "0.0.9-1-121", claim: q.claimToken }, mirror)).ok, true);
  });
});
