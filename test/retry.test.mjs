// The paying agent's retry decision, against both server contracts. Old-style bodies are copied verbatim
// from server.mjs at 0002891 (the version live on kajota-hub), which sends no `retryable` flag.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { retryDecision } from "../src/retry.mjs";

describe("agent retry decision", () => {
  it("retries an old-style 402 for mirror lag or a concurrent redemption (no retryable flag)", () => {
    for (const error of ["transaction not found on mirror node (yet)", "redemption in progress, retry", "no transaction in mirror node response"]) {
      assert.deepEqual(retryDecision(402, { error, x402Version: 1, accepts: [] }), { retry: true, waitS: 2 }, error);
    }
  });
  it("retries an old-style 402 for a busy or failing mirror node, but not for a mirror 4xx", () => {
    for (const error of ["mirror node error 500", "mirror node error 503", "mirror node error 429", "could not fetch payer key (503)", "could not fetch payer key (429)"]) {
      assert.equal(retryDecision(402, { error }).retry, true, error);
    }
    for (const error of ["mirror node error 400", "could not fetch payer key (404)", "mirror node error 5000"]) {
      assert.equal(retryDecision(402, { error }).retry, false, error);
    }
  });
  it("stops on an old-style final rejection", () => {
    for (const error of ["payment already used", "payer signature does not match", "transaction result INSUFFICIENT_PAYER_BALANCE",
      "paid 50 tinybar to 0.0.11768485, need 10000000", "nonce expired 5s ago; request a new quote"]) {
      assert.equal(retryDecision(402, { error }).retry, false, error);
    }
  });
  it("retries an old-style 429 (no flag) using Retry-After, capped at 60 s, and any 5xx", () => {
    assert.deepEqual(retryDecision(429, { error: "too many payment proofs; limit 30/min per IP" }, "60"), { retry: true, waitS: 60 });
    assert.deepEqual(retryDecision(429, {}, "600"), { retry: true, waitS: 60 });
    assert.deepEqual(retryDecision(429, {}, null), { retry: true, waitS: 10 });
    assert.deepEqual(retryDecision(502, { error: "verification failed: fetch failed" }), { retry: true, waitS: 2 });
  });
  it("follows the explicit flag from current servers, even when the message would match the old pattern", () => {
    assert.equal(retryDecision(402, { error: "transaction not found on the mirror node yet; retry in a few seconds", code: "not_found", retryable: true }).retry, true);
    assert.equal(retryDecision(402, { error: "could not fetch the payer's key (mirror node 404)", code: "mirror_error", retryable: false }).retry, false);
    assert.equal(retryDecision(402, { error: "payment already used", code: "already_used", retryable: false }).retry, false);
    assert.equal(retryDecision(402, { error: "something not found", retryable: false }).retry, false);
  });
  it("treats an empty or unparseable body as final unless the status says otherwise", () => {
    assert.equal(retryDecision(402, {}).retry, false);
    assert.equal(retryDecision(400, undefined).retry, false);
  });
});
