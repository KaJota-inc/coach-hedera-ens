// Run: node test.mjs  — no network needed; the mirror node is stubbed.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import { PrivateKey } from "@hashgraph/sdk";

const dir = mkdtempSync(join(tmpdir(), "coach-test-"));
process.env.HEDERA_PAYEE_ACCOUNT = "0.0.5005";
process.env.PRICE_TINYBARS = "100";
process.env.NONCE_SECRET = "test-secret";
process.env.USED_TXIDS_FILE = join(dir, "used.json");
const load = (v) => import(`./server.mjs?v=${v}`); // fresh module instance = simulated restart
const S = await load(1);

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`ok - ${name}`); };

const NOW = 1_800_000_000; // seconds
const payer = PrivateKey.generateECDSA();
const otherKey = PrivateKey.generateECDSA();
const nonce = S.issueNonce(NOW);
const memo = (n = nonce) => Buffer.from(`coach-x402:${n}`).toString("base64");
const txBody = ({ result = "SUCCESS", amount = 100, ts = NOW + 5, memoB64 = memo() } = {}) => ({
  transactions: [{ result, consensus_timestamp: `${ts}.000000001`, memo_base64: memoB64,
    transfers: [{ account: "0.0.5005", amount }, { account: "0.0.9", amount: -amount }] }],
});
// Stub mirror: routes /transactions/{id} and /accounts/{id}; optional delay to expose races.
// Like the real mirror, it resolves leading-zero id variants and answers with the canonical transaction_id.
const canonical = (raw) => { const [acct, s, ns] = raw.split("-"); return `${acct.split(".").map((x) => BigInt(x).toString()).join(".")}-${BigInt(s)}-${ns.padStart(9, "0")}`; };
const mirror = (tx, { delay = 0, key = payer.publicKey, status = 200 } = {}) => async (url) => {
  if (delay) await new Promise((r) => setTimeout(r, delay));
  if (url.includes("/accounts/")) return { status: 200, ok: true, json: async () => ({ key: { _type: "ECDSA_SECP256K1", key: key.toStringRaw() } }) };
  const id = canonical(decodeURIComponent(url.split("/transactions/")[1]));
  const body = tx && { transactions: tx.transactions.map((t) => ({ transaction_id: id, ...t })) };
  return { status, ok: status < 300, json: async () => body };
};
const sign = (txId, k = payer) => Buffer.from(k.sign(Buffer.from(S.normaliseTxId(txId)))).toString("hex");
const proof = (txId, k = payer) => ({ txId, signature: sign(txId, k) });
const verify = (p, f, now = NOW + 10) => S.verifyPayment(p, f, now);

await check("normalises both tx id formats", () => {
  assert.equal(S.normaliseTxId("0.0.9@1733500000.038913427"), "0.0.9-1733500000-038913427");
  assert.equal(S.normaliseTxId("0.0.9-1733500000-038913427"), "0.0.9-1733500000-038913427");
  assert.equal(S.normaliseTxId("nonsense"), null);
  assert.equal(S.normaliseTxId("0.0.9-1733500000-0389134270"), null); // >9-digit nanos, as the mirror rejects
});
// review B3: leading-zero variants resolve to one transaction on the mirror, so they must be one id here
await check("leading-zero tx id variants canonicalise to one id", () => {
  const variants = ["0.0.011768477-1796594177-506864386", "00.0.11768477-1796594177-506864386",
    "0.0.11768477-01796594177-506864386", "0.0.11768477@1796594177.506864386"];
  for (const v of variants) assert.equal(S.normaliseTxId(v), "0.0.11768477-1796594177-506864386");
});
await check("one payment presented as many leading-zero variants is served exactly once", async () => {
  const variants = ["0.0.9-1-50", "0.0.09-1-50", "00.0.9-1-50", "0.0.9-01-50", "0.0.9@1.000000050"];
  const results = [];
  for (const v of variants) results.push(await verify({ txId: v, signature: sign(v) }, mirror(txBody())));
  assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results.map((r) => r.reason)));
});
await check("a mirror record whose id differs from the presented one is rejected", async () => {
  const body = txBody(); body.transactions[0].transaction_id = "0.0.9-1-000000999";
  assert.match((await verify(proof("0.0.9-1-51"), mirror(body))).reason, /returned transaction/);
});
await check("402 terms carry payTo and a fresh nonce + memo", () => {
  const a = S.paymentRequirements("/api/coach", NOW).accepts[0];
  assert.equal(a.payTo, "0.0.5005");
  assert.match(a.extra.memo, /^coach-x402:\d+\.[0-9a-f]{16}$/);
});
await check("rejects a malformed tx id", async () => assert.equal((await verify({ txId: "bad", signature: "00" }, mirror(txBody()))).ok, false));
await check("not-yet-on-mirror is retryable", async () => assert.match((await verify(proof("0.0.9-1-1"), mirror(null, { status: 404 }))).reason, /not found/));
await check("rejects a failed transaction", async () => assert.match((await verify(proof("0.0.9-1-2"), mirror(txBody({ result: "INSUFFICIENT_PAYER_BALANCE" })))).reason, /result/));
await check("rejects underpayment", async () => assert.match((await verify(proof("0.0.9-1-3"), mirror(txBody({ amount: 50 })))).reason, /need 100/));

// (c) freshness
await check("rejects a payment older than the freshness window", async () =>
  assert.match((await verify(proof("0.0.9-1-20"), mirror(txBody({ ts: NOW - 3600 })), NOW + 10)).reason, /too old|expired/));
await check("rejects an expired nonce", async () => {
  const old = S.issueNonce(NOW - 3600);
  assert.match((await verify(proof("0.0.9-1-21"), mirror(txBody({ memoB64: memo(old) })), NOW + 10)).reason, /expired/);
});
// nonce binding
await check("rejects a payment without our nonce memo", async () =>
  assert.match((await verify(proof("0.0.9-1-22"), mirror(txBody({ memoB64: Buffer.from("hello").toString("base64") })))).reason, /memo/));
await check("rejects a forged nonce", async () =>
  assert.match((await verify(proof("0.0.9-1-23"), mirror(txBody({ memoB64: memo(`${NOW}.0123456789abcdef`) })))).reason, /nonce/));
// (d) front-running: only the payer's key can redeem
await check("rejects a missing payer signature", async () =>
  assert.match((await verify({ txId: "0.0.9-1-24" }, mirror(txBody()))).reason, /signature/));
await check("rejects a signature from someone other than the payer (front-run)", async () =>
  assert.match((await verify(proof("0.0.9-1-25", otherKey), mirror(txBody()))).reason, /signature/));

await check("accepts a fresh, nonce-bound, payer-signed payment once", async () => {
  const ok = await verify(proof("0.0.9-1-4"), mirror(txBody()));
  assert.equal(ok.ok, true, ok.reason);
  assert.match((await verify(proof("0.0.9-1-4"), mirror(txBody()))).reason, /already used/);
});
// (a) race: concurrent presentations of one tx id must yield exactly one acceptance
await check("concurrent replay of one tx id is accepted exactly once", async () => {
  const slow = mirror(txBody(), { delay: 50 });
  const r = await Promise.all([1, 2, 3].map(() => verify(proof("0.0.9-1-7"), slow)));
  assert.equal(r.filter((x) => x.ok).length, 1);
});
await check("a failed verification releases the reservation for a retry", async () => {
  assert.equal((await verify(proof("0.0.9-1-8"), mirror(null, { status: 404 }))).ok, false);
  assert.equal((await verify(proof("0.0.9-1-8"), mirror(txBody()))).ok, true);
});
// (b) persistence across restart
await check("used tx ids survive a restart", async () => {
  const S2 = await load(2);
  assert.match((await S2.verifyPayment(proof("0.0.9-1-4"), mirror(txBody()), NOW + 10)).reason, /already used/);
});
// review B1: an attacker who can't sign as the payer must not be able to block the payer
await check("a wrong-signature attempt in flight does not block the real payer", async () => {
  const slow = mirror(txBody(), { delay: 50 });
  const [attacker, legit] = await Promise.all([verify(proof("0.0.9-1-30", otherKey), slow), verify(proof("0.0.9-1-30"), slow)]);
  assert.match(attacker.reason, /signature/);
  assert.equal(legit.ok, true, legit.reason);
});
// review B2: a failed persist must not fail (and so burn) a paid call
await check("an unwritable replay file still serves the paid call, and still blocks replay in-process", async () => {
  const saved = process.env.USED_TXIDS_FILE;
  process.env.USED_TXIDS_FILE = "/dev/null/nope/used.json";
  const S3 = await load(3);
  process.env.USED_TXIDS_FILE = saved;
  const first = await S3.verifyPayment(proof("0.0.9-1-31"), mirror(txBody()), NOW + 10);
  assert.equal(first.ok, true, first.reason);
  assert.match((await S3.verifyPayment(proof("0.0.9-1-31"), mirror(txBody()), NOW + 10)).reason, /already used/);
});
// review nits
await check("a corrupt replay file does not crash boot", async () => {
  const saved = process.env.USED_TXIDS_FILE, bad = join(dir, "corrupt.json");
  writeFileSync(bad, "{not json");
  process.env.USED_TXIDS_FILE = bad;
  await load(4);
  process.env.USED_TXIDS_FILE = saved;
});
await check("refuses to start with the placeholder NONCE_SECRET", async () => {
  process.env.NONCE_SECRET = "change-me";
  await assert.rejects(load(5), /placeholder/);
  process.env.NONCE_SECRET = "test-secret";
});
await check("a staking payout to the payee does not count as payment", async () => {
  const body = txBody({ amount: 100 });
  body.transactions[0].staking_reward_transfers = [{ account: "0.0.5005", amount: 60 }];
  assert.match((await verify(proof("0.0.9-1-32"), mirror(body))).reason, /paid 40/);
});

// paid product
await check("answer falls back to the template without a Gemini key", async () => {
  delete process.env.GEMINI_API_KEY;
  const a = await S.coachAnswer("price my soap?");
  assert.equal(a.source, "template");
  assert.match(a.answer, /price my soap/);
});
await check("answer uses Gemini when it responds, template when it fails", async () => {
  process.env.GEMINI_API_KEY = "test-key";
  const good = async (url, init) => {
    assert.match(url, /gemini-2\.5-flash:generateContent$/);
    assert.equal(init.headers["x-goog-api-key"], "test-key");
    return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: "Raise prices 5%." }] } }] }) };
  };
  assert.deepEqual(await S.coachAnswer("q", good), { answer: "Raise prices 5%.", source: "gemini-2.5-flash" });
  const bad = async () => ({ ok: false, status: 429 });
  assert.equal((await S.coachAnswer("q", bad)).source, "template");
  delete process.env.GEMINI_API_KEY;
});

await check("feed headline counts only redeemed full-price payments, excluding team and spam", () => {
  const t = (id, { result = "SUCCESS", memo = "coach-x402:1.ab", amount = 100, account = "0.0.5005" } = {}) => ({ result, transaction_id: id,
    consensus_timestamp: "1.1", memo_base64: Buffer.from(memo).toString("base64"), transfers: [{ account, amount }] });
  const redeemed = new Set(["0.0.21-1-1", "0.0.11768477-1-2"]);
  const spam = Array.from({ length: 50 }, (_, i) => t(`0.0.66-1-${i}`, { memo: "coach-x402 lol", amount: 1 }));
  const f = S.summariseFeed([
    t("0.0.21-1-1"),                                   // outside agent, served: counts
    t("0.0.11768477-1-2"),                             // team test, served: shown, not earned
    t("0.0.22-1-3"),                                   // paid in full but never redeemed: shown, not counted
    t("0.0.23-1-4", { result: "INSUFFICIENT_PAYER_BALANCE" }),
    t("0.0.24-1-5", { memo: "faucet", amount: 500 }),
    t("0.0.25-1-6", { account: "0.0.7" }),
    ...spam,
  ], redeemed);
  assert.equal(f.servedCalls, 2);
  assert.equal(f.teamTestCalls, 1);
  assert.equal(f.externalCalls, 1);
  assert.equal(f.externalEarnedTinybar, 100);
  assert.deepEqual(f.payments.map((p) => [p.txId, p.served, p.team]),
    [["0.0.21-1-1", true, false], ["0.0.11768477-1-2", true, true], ["0.0.22-1-3", false, false]]);
});
await check("payment proofs are rate-limited per IP per minute", () => {
  const ok = Array.from({ length: 31 }, () => S.allowProof("1.2.3.4", NOW));
  assert.equal(ok.filter(Boolean).length, 30);
  assert.equal(S.allowProof("5.6.7.8", NOW), true);          // other IPs unaffected
  assert.equal(S.allowProof("1.2.3.4", NOW + 60), true);     // next minute resets
});
await check("an unparseable payer key from the mirror is a clean rejection", async () => {
  const garbled = async (url) => url.includes("/accounts/")
    ? { status: 200, ok: true, json: async () => ({ key: { _type: "ECDSA_SECP256K1", key: "zz-not-hex" } }) }
    : { status: 200, ok: true, json: async () => txBody() };
  assert.match((await verify(proof("0.0.9-1-40"), garbled)).reason, /could not be parsed/);
});

// robustness: one bad request must not take the server down
await check("a malformed Host header gets a 400 and the server keeps serving", async () => {
  await new Promise((r) => S.server.listen(0, "127.0.0.1", r));
  const { port } = S.server.address();
  const raw = await new Promise((resolve, reject) => {
    const sock = net.connect(port, "127.0.0.1", () => sock.end("GET /healthz HTTP/1.1\r\nHost: a b\r\nConnection: close\r\n\r\n"));
    let out = ""; sock.on("data", (d) => (out += d)); sock.on("end", () => resolve(out)); sock.on("error", reject);
  });
  assert.match(raw, /^HTTP\/1\.1 (200|400)/);
  await new Promise((r) => setTimeout(r, 50)); // give an unhandled rejection the chance to crash us
  const res = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.equal(res.status, 200);
  await new Promise((r) => S.server.close(r));
});
await check("a non-numeric price refuses to boot instead of accepting any amount", async () => {
  process.env.PRICE_TINYBARS = "abc";
  await assert.rejects(load(6), /PRICE_TINYBARS must be a positive integer/);
  process.env.PRICE_TINYBARS = "100";
});

await check("rate-limit key is the rightmost public X-Forwarded-For hop", () => {
  // behind Render + the hub's Caddy: client-injected, then what Render saw, then private proxy hops
  assert.equal(S.clientIp("6.6.6.6, 203.0.113.7, 10.1.2.3", "127.0.0.1"), "203.0.113.7");
  assert.equal(S.clientIp("203.0.113.7, 172.20.0.5, 100.64.1.1", "::1"), "203.0.113.7");
  assert.equal(S.clientIp("", "198.51.100.9"), "198.51.100.9");               // no proxy: socket address
  assert.equal(S.clientIp("10.0.0.1, 192.168.1.1", "10.9.9.9"), "10.9.9.9");   // all private: socket address
  assert.equal(S.clientIp("203.0.113.7, notanip", "10.9.9.9"), "203.0.113.7");  // junk hops skipped
});

rmSync(dir, { recursive: true, force: true });
console.log(`all ${passed} checks passed`);
