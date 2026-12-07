// Every payment guard, one by one. The mirror node is stubbed; no network.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { PrivateKey } from "@hashgraph/sdk";
import { createNonces, createPayments, netTinybarTo } from "../src/payments.mjs";
import { createReplayStore } from "../src/replay-store.mjs";
import {
  NOW, PAYEE, PRICE, SECRET, memoB64, nonceAt, otherKey, payerKey, proof, quietLog, sign, stubMirror, testConfig, tmpFile, txRecord,
} from "./helpers.mjs";

// A fresh verifier with its own replay file. `at` is the verifier's clock.
function verifier({ at = NOW + 10, config = testConfig(), file = tmpFile() } = {}) {
  const store = createReplayStore(file, { log: quietLog });
  let mirror = stubMirror();
  const payments = createPayments({ config, store, fetch: (...a) => mirror(...a), now: () => at });
  return {
    store,
    requirements: payments.requirements,
    verify: (p, m = stubMirror()) => { mirror = m; return payments.verify(p); },
  };
}

describe("402 payment terms", () => {
  it("carry the price, payTo, a fresh nonce and the memo to use", () => {
    const a = verifier().requirements("/api/coach").accepts[0];
    assert.equal(a.network, "hedera-testnet");
    assert.equal(a.asset, "HBAR");
    assert.equal(a.payTo, PAYEE);
    assert.equal(a.maxAmountRequired, String(PRICE));
    assert.match(a.extra.memo, /^coach-x402:\d+\.100\.[0-9a-f]{16}\.[0-9a-f]{16}$/);
    assert.equal(a.extra.memo, `coach-x402:${a.extra.nonce}`);
    assert.equal(a.extra.expiresAt, NOW + 10 + 600);
  });
});

describe("happy path", () => {
  it("accepts a fresh, nonce-bound, payer-signed, full-price payment", async () => {
    const r = await verifier().verify(proof("0.0.9-1-4"));
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.txId, "0.0.9-1-000000004");
    assert.equal(r.paid, PRICE);
  });
  it("accepts the wallet form (0.0.x@s.n) as well as the mirror form", async () => {
    assert.equal((await verifier().verify(proof("0.0.9@1.000000004"))).ok, true);
  });
  it("accepts an Ed25519 payer key", async () => {
    const ed = PrivateKey.generateED25519();
    const r = await verifier().verify(proof("0.0.9-1-5", ed), stubMirror({ key: ed, keyType: "ED25519" }));
    assert.equal(r.ok, true, r.reason);
  });
  it("accepts a real mirror-node record (testnet tx 0.0.11768477-1796641710-960132341)", async () => {
    // Recorded verbatim from the public testnet mirror node. Its memo nonce was minted with the
    // production secret, which is not in the repo, so the memo is re-minted with the test secret.
    const real = JSON.parse(readFileSync(new URL("./fixtures/mirror-tx-0.0.11768477-1796641710-960132341.json", import.meta.url)));
    const record = real.transactions[0];
    assert.match(Buffer.from(record.memo_base64, "base64").toString(), /^coach-x402:\d+\.[0-9a-f]{16}$/);
    const at = Number(record.consensus_timestamp.split(".")[0]) + 30;
    const config = testConfig({ HEDERA_PAYEE_ACCOUNT: "0.0.11768485", PRICE_TINYBARS: "10000000" });
    const memo = memoB64(`coach-x402:${nonceAt(at - 31, { payee: "0.0.11768485" })}`);
    const fetchImpl = async (url) => url.includes("/accounts/")
      ? { status: 200, ok: true, json: async () => ({ key: { _type: "ECDSA_SECP256K1", key: payerKey.publicKey.toStringRaw() } }) }
      : { status: 200, ok: true, json: async () => ({ transactions: [{ ...record, memo_base64: memo }] }) };
    const r = await verifier({ at, config }).verify(proof(record.transaction_id), fetchImpl);
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.paid, 10_000_000);
  });
});

describe("guard: the proof is well-formed", () => {
  it("rejects a malformed tx id without calling the mirror node", async () => {
    const m = stubMirror();
    const r = await verifier().verify({ txId: "bad", signature: sign("0.0.9-1-1") }, m);
    assert.equal(r.code, "malformed_tx_id");
    assert.equal(m.calls.length, 0);
  });
  it("rejects a missing or non-hex signature", async () => {
    assert.equal((await verifier().verify({ txId: "0.0.9-1-1" })).code, "malformed_signature");
    assert.equal((await verifier().verify({ txId: "0.0.9-1-1", signature: "zz".repeat(64) })).code, "malformed_signature");
  });
});

describe("guard: only the payer can redeem (front-running)", () => {
  it("rejects a signature by any key other than the payer's, before touching the transaction", async () => {
    const m = stubMirror();
    const r = await verifier().verify(proof("0.0.9-1-25", otherKey), m);
    assert.equal(r.code, "bad_signature");
    assert.match(r.reason, /does not match/);
    assert.ok(m.calls.every((u) => u.includes("/accounts/")), "no transaction lookup before authentication");
  });
  it("rejects a signature over a different tx id", async () => {
    const r = await verifier().verify({ txId: "0.0.9-1-26", signature: sign("0.0.9-1-27") });
    assert.equal(r.code, "bad_signature");
  });
  it("fails closed on key lists, threshold keys and unparseable keys", async () => {
    assert.match((await verifier().verify(proof("0.0.9-1-28"), stubMirror({ keyType: "ProtobufEncoded" }))).reason, /unsupported/);
    assert.match((await verifier().verify(proof("0.0.9-1-29"), stubMirror({ key: "zz-not-hex" }))).reason, /could not be parsed/);
  });
  it("fails closed when the payer account cannot be fetched, retryably if the mirror is busy or down", async () => {
    const missing = await verifier().verify(proof("0.0.9-1-30"), stubMirror({ accountStatus: 404 }));
    assert.deepEqual([missing.ok, missing.code, missing.retryable], [false, "mirror_error", false]);
    for (const accountStatus of [429, 503]) {
      const busy = await verifier().verify(proof("0.0.9-1-30"), stubMirror({ accountStatus }));
      assert.deepEqual([busy.ok, busy.code, busy.retryable], [false, "mirror_error", true], String(accountStatus));
    }
  });
  it("rejects a valid ECDSA signature with trailing bytes appended", async () => {
    const r = await verifier().verify({ txId: "0.0.9-1-31", signature: sign("0.0.9-1-31") + "00".repeat(8) });
    assert.equal(r.code, "malformed_signature");
  });
});

describe("guard: one payment buys exactly one call (replay)", () => {
  it("rejects the same tx id the second time", async () => {
    const v = verifier();
    assert.equal((await v.verify(proof("0.0.9-1-4"))).ok, true);
    const m = stubMirror();
    assert.equal((await v.verify(proof("0.0.9-1-4"), m)).code, "already_used");
    assert.equal(m.calls.length, 0, "a known replay costs no mirror-node lookups");
  });
  it("treats leading-zero and wallet-form variants of one id as the same payment", async () => {
    const v = verifier();
    const variants = ["0.0.9-1-50", "0.0.09-1-50", "00.0.9-1-50", "0.0.9-01-50", "0.0.9@1.000000050", " 0.0.9-1-000000050 "];
    const results = [];
    for (const id of variants) results.push(await v.verify(proof(id)));
    assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results.map((r) => r.code)));
  });
  it("accepts exactly one of several concurrent redemptions", async () => {
    const v = verifier();
    const slow = stubMirror({ delay: 30 });
    const results = await Promise.all([1, 2, 3, 4].map(() => v.verify(proof("0.0.9-1-7"), slow)));
    assert.equal(results.filter((r) => r.ok).length, 1);
    for (const r of results.filter((x) => !x.ok)) assert.ok(["in_progress", "already_used"].includes(r.code), r.code);
  });
  it("does not let a wrong-signature attempt in flight block the real payer", async () => {
    const v = verifier();
    const slow = stubMirror({ delay: 30 });
    const [attacker, payer] = await Promise.all([v.verify(proof("0.0.9-1-31", otherKey), slow), v.verify(proof("0.0.9-1-31"), slow)]);
    assert.equal(attacker.code, "bad_signature");
    assert.equal(payer.ok, true, payer.reason);
  });
  it("releases the reservation after a failed check, so the payer can retry", async () => {
    const v = verifier();
    assert.equal((await v.verify(proof("0.0.9-1-8"), stubMirror({ records: null }))).code, "not_found");
    assert.equal((await v.verify(proof("0.0.9-1-8"))).ok, true);
  });
  it("releases the reservation when the mirror lookup throws", async () => {
    const v = verifier();
    const down = async (url) => { if (url.includes("/transactions/")) throw new Error("ECONNRESET"); return stubMirror()(url); };
    await assert.rejects(v.verify(proof("0.0.9-1-9"), down), /ECONNRESET/);
    assert.equal((await v.verify(proof("0.0.9-1-9"))).ok, true);
  });
  it("remembers redeemed ids across a restart", async () => {
    const file = tmpFile();
    assert.equal((await verifier({ file }).verify(proof("0.0.9-1-10"))).ok, true);
    assert.equal((await verifier({ file }).verify(proof("0.0.9-1-10"))).code, "already_used");
  });
});

describe("guard: the mirror record is the transaction that was signed, and it succeeded", () => {
  it("treats not-yet-on-mirror as retryable", async () => {
    const r = await verifier().verify(proof("0.0.9-1-11"), stubMirror({ records: null }));
    assert.deepEqual([r.code, r.retryable], ["not_found", true]);
  });
  it("treats mirror 5xx as retryable and 4xx as final", async () => {
    const r = await verifier().verify(proof("0.0.9-1-12"), stubMirror({ status: 503 }));
    assert.deepEqual([r.code, r.retryable], ["mirror_error", true]);
    assert.equal((await verifier().verify(proof("0.0.9-1-13"), stubMirror({ status: 400 }))).retryable, false);
  });
  it("rejects a record whose id differs from the one presented", async () => {
    const r = await verifier().verify(proof("0.0.9-1-51"), stubMirror({ records: [txRecord({ transaction_id: "0.0.9-1-000000999" })] }));
    assert.equal(r.code, "id_mismatch");
  });
  it("rejects a failed transaction", async () => {
    const r = await verifier().verify(proof("0.0.9-1-14"), stubMirror({ records: [txRecord({ result: "INSUFFICIENT_PAYER_BALANCE" })] }));
    assert.equal(r.code, "tx_failed");
  });
  it("judges the parent record (SUCCESS if any, else the earliest), ignoring child and scheduled records", async () => {
    const child = txRecord({ nonce: 1, ts: NOW + 1 });
    const scheduled = txRecord({ scheduled: true, ts: NOW + 1 });
    const failedFirst = [txRecord({ ts: NOW + 6 }), txRecord({ result: "INVALID_PAYER_SIGNATURE", ts: NOW + 5 })];
    const allFailed = [txRecord({ result: "DUPLICATE_TRANSACTION", ts: NOW + 6 }), txRecord({ result: "INVALID_PAYER_SIGNATURE", ts: NOW + 5 })];
    assert.equal((await verifier().verify(proof("0.0.9-1-15"), stubMirror({ records: [child, scheduled] }))).code, "not_found");
    assert.equal((await verifier().verify(proof("0.0.9-1-16"), stubMirror({ records: failedFirst }))).ok, true, "a failed duplicate must not shadow the success");
    assert.match((await verifier().verify(proof("0.0.9-1-18"), stubMirror({ records: allFailed }))).reason, /INVALID_PAYER_SIGNATURE/);
    const parentUnpaid = [child, txRecord({ amount: 0 })];
    assert.equal((await verifier().verify(proof("0.0.9-1-17"), stubMirror({ records: parentUnpaid }))).code, "underpaid");
  });
});

describe("guard: the payment is bound to a quote from this server (memo nonce)", () => {
  const withMemo = (text) => stubMirror({ records: [txRecord({ memo: memoB64(text) })] });
  it("rejects a memo without the Coach prefix (e.g. an unrelated transfer to the payee)", async () => {
    assert.equal((await verifier().verify(proof("0.0.9-1-22"), withMemo("hello"))).code, "bad_memo");
    assert.equal((await verifier().verify(proof("0.0.9-1-23"), stubMirror({ records: [txRecord({ memo: null })] }))).code, "bad_memo");
  });
  it("rejects a forged nonce, a nonce from another secret, and a nonce for another payee", async () => {
    for (const [i, nonce] of [`${NOW}.100.0123456789abcdef.0123456789abcdef`, `${NOW}.0123456789abcdef.0123456789abcdef`, nonceAt(NOW, { secret: "another-secret-0123" }), nonceAt(NOW, { payee: "0.0.6006" })].entries()) {
      assert.equal((await verifier().verify(proof(`0.0.9-1-6${i}`), withMemo(`coach-x402:${nonce}`))).code, "bad_nonce", nonce);
    }
  });
  it("rejects trailing junk after a valid nonce", async () => {
    assert.equal((await verifier().verify(proof("0.0.9-1-24"), withMemo(`coach-x402:${nonceAt()}x`))).code, "bad_nonce");
  });
  it("rejects a payment that reached consensus after its quote expired, or before it was issued", async () => {
    const expired = withMemo(`coach-x402:${nonceAt(NOW - 700)}`); // consensus at NOW+5: 105 s past the 600 s TTL
    assert.match((await verifier().verify(proof("0.0.9-1-32"), expired)).reason, /after the quote expired/);
    const future = withMemo(`coach-x402:${nonceAt(NOW + 3600)}`);
    assert.match((await verifier().verify(proof("0.0.9-1-33"), future)).reason, /before the quote was issued/);
  });
  it("judges the quote at consensus time: paid in time but verified after the TTL is still served", async () => {
    const paidAtSecond595 = withMemo(`coach-x402:${nonceAt(NOW - 590)}`); // consensus at NOW+5 = issue+595 s
    const r = await verifier({ at: NOW + 200 }).verify(proof("0.0.9-1-34"), paidAtSecond595); // now = issue+790 s
    assert.equal(r.ok, true, r.reason);
  });
});

describe("guard: the payment is fresh", () => {
  it("rejects a payment whose consensus time is older than MAX_PAYMENT_AGE_S, even with a valid quote", async () => {
    const r = await verifier().verify(proof("0.0.9-1-34"), stubMirror({ records: [txRecord({ ts: NOW - 3600 })] }));
    assert.equal(r.code, "too_old");
  });
  it("fails closed on a malformed consensus timestamp", async () => {
    const r = await verifier().verify(proof("0.0.9-1-35"), stubMirror({ records: [{ ...txRecord(), consensus_timestamp: "soon" }] }));
    assert.equal(r.code, "too_old");
  });
});

describe("guard: the payee received at least the price", () => {
  const paying = (overrides) => stubMirror({ records: [txRecord(overrides)] });
  it("accepts exactly the price and rejects one tinybar less", async () => {
    assert.equal((await verifier().verify(proof("0.0.9-1-36"), paying({ amount: PRICE }))).ok, true);
    assert.equal((await verifier().verify(proof("0.0.9-1-37"), paying({ amount: PRICE - 1 }))).code, "underpaid");
  });
  it("rejects a payment to a different account", async () => {
    assert.match((await verifier().verify(proof("0.0.9-1-38"), paying({ to: "0.0.7" }))).reason, /paid 0 tinybar/);
  });
  it("does not count a staking reward paid to the payee", async () => {
    const r = await verifier().verify(proof("0.0.9-1-39"), paying({ staking_reward_transfers: [{ account: PAYEE, amount: 60 }] }));
    assert.match(r.reason, /paid 40 tinybar/);
  });
  it("counts the payee's net movement, not just its credits", () => {
    const tx = { transfers: [{ account: PAYEE, amount: 150 }, { account: PAYEE, amount: -80, is_approval: true }] };
    assert.equal(netTinybarTo(PAYEE, tx), 70);
  });
});

describe("guard: a quote is honoured at the price it was issued at (adaptive pricing)", () => {
  const paying = (memo, amount) => stubMirror({ records: [txRecord({ memo: memoB64(memo), amount })] });
  it("a raised quote must be paid in full; the floor price no longer suffices", async () => {
    const v = verifier();
    const memo = v.requirements("/api/coach", { quote: 3 * PRICE }).accepts[0].extra.memo;
    assert.equal(v.requirements("/api/coach", { quote: 3 * PRICE }).accepts[0].maxAmountRequired, String(3 * PRICE));
    const short = await v.verify(proof("0.0.9-1-200"), paying(memo, 3 * PRICE - 1));
    assert.equal(short.code, "underpaid");
    const r = await v.verify(proof("0.0.9-1-201"), paying(memo, 3 * PRICE));
    assert.deepEqual([r.ok, r.price], [true, 3 * PRICE]);
  });
  it("rejects a memo whose price was edited down, and never quotes below the floor", async () => {
    const v = verifier();
    const memo = v.requirements("/api/coach", { quote: 3 * PRICE }).accepts[0].extra.memo;
    const edited = memo.replace(`.${3 * PRICE}.`, `.${PRICE}.`);
    assert.notEqual(edited, memo);
    assert.equal((await v.verify(proof("0.0.9-1-202"), paying(edited, PRICE))).code, "bad_nonce");
    assert.equal(v.requirements("/api/coach", { quote: 1 }).accepts[0].maxAmountRequired, String(PRICE));
  });
  it("refuses to mint a nonce for a zero, fractional or unsafe price", () => {
    const n = createNonces({ secret: SECRET, payee: PAYEE, ttlS: 600 });
    for (const bad of [0, -1, 1.5, NaN, 2 ** 53]) assert.throws(() => n.issue(NOW, bad), /cannot quote/);
  });
});
