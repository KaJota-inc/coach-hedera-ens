// Run: node test.mjs  — no network needed; the mirror node is stubbed.
import assert from "node:assert/strict";
process.env.HEDERA_PAYEE_ACCOUNT = "0.0.5005";
process.env.PRICE_TINYBARS = "100";
const { normaliseTxId, verifyPayment, paymentRequirements } = await import("./server.mjs");

const stub = (status, body) => async () => ({ status, ok: status < 300, json: async () => body });
const tx = (result, amount) => ({ transactions: [{ result, consensus_timestamp: "1.2", transfers: [{ account: "0.0.5005", amount }, { account: "0.0.9", amount: -amount }] }] });

assert.equal(normaliseTxId("0.0.9@1733500000.123"), "0.0.9-1733500000-123");
assert.equal(normaliseTxId("nonsense"), null);
assert.equal(paymentRequirements("/api/coach").accepts[0].payTo, "0.0.5005");

assert.equal((await verifyPayment("bad")).ok, false);
assert.equal((await verifyPayment("0.0.9-1-1", stub(404))).ok, false);
assert.match((await verifyPayment("0.0.9-1-2", stub(200, tx("INSUFFICIENT_PAYER_BALANCE", 100)))).reason, /result/);
assert.match((await verifyPayment("0.0.9-1-3", stub(200, tx("SUCCESS", 50)))).reason, /need 100/);
const ok = await verifyPayment("0.0.9-1-4", stub(200, tx("SUCCESS", 100)));
assert.equal(ok.ok, true);
assert.match((await verifyPayment("0.0.9-1-4", stub(200, tx("SUCCESS", 100)))).reason, /already used/);
console.log("all 9 checks passed");
