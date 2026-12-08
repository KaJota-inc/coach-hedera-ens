// The paid product (Gemini with a template fallback) and the public earnings feed.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { coachAnswer } from "../src/coach.mjs";
import { createFeed, summariseFeed } from "../src/feed.mjs";
import { clientIp, pickClientIp } from "../src/rate-limit.mjs";
import { PAYEE, PRICE, quietLog, testConfig } from "./helpers.mjs";

describe("coach answer", () => {
  const opts = { model: "gemini-2.5-flash", timeoutMs: 1000, log: quietLog };
  it("uses the template when no Gemini key is configured", async () => {
    const a = await coachAnswer("price my soap?", { ...opts, apiKey: null });
    assert.equal(a.source, "template");
    assert.match(a.answer, /price my soap/);
  });
  it("uses Gemini when it answers, and falls back to the template when it fails", async () => {
    const good = async (url, init) => {
      assert.match(url, /gemini-2\.5-flash:generateContent$/);
      assert.equal(init.headers["x-goog-api-key"], "test-key");
      return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: "Raise prices 5%." }] } }] }) };
    };
    assert.deepEqual(await coachAnswer("q", { ...opts, apiKey: "test-key", fetch: good }), { answer: "Raise prices 5%.", source: "gemini-2.5-flash" });
    for (const bad of [async () => ({ ok: false, status: 429 }), async () => ({ ok: true, json: async () => ({}) }), async () => { throw new Error("timeout"); }]) {
      assert.equal((await coachAnswer("q", { ...opts, apiKey: "test-key", fetch: bad })).source, "template");
    }
  });
  it("caps the question at 500 characters and defaults an empty one", async () => {
    assert.ok((await coachAnswer("x".repeat(2000), { ...opts, apiKey: null })).answer.length < 700);
    assert.match((await coachAnswer("   ", { ...opts, apiKey: null })).answer, /grow my small shop/);
  });
});

describe("earnings feed", () => {
  it("counts only redeemed full-price payments, and separates team tests from outside earnings", () => {
    const t = (id, { result = "SUCCESS", memo = "coach-x402:1.ab", amount = PRICE, account = PAYEE } = {}) => ({
      result, transaction_id: id, consensus_timestamp: "1.1", memo_base64: Buffer.from(memo).toString("base64"), transfers: [{ account, amount }],
    });
    const redeemed = new Set(["0.0.21-1-1", "0.0.11768477-1-2"]);
    const spam = Array.from({ length: 50 }, (_, i) => t(`0.0.66-1-${i}`, { memo: "coach-x402 lol", amount: 1 }));
    const f = summariseFeed([
      t("0.0.21-1-1"),                                   // outside agent, served: counts
      t("0.0.11768477-1-2"),                             // team test, served: shown, not earned
      t("0.0.22-1-3"),                                   // paid in full but never redeemed here: shown, not counted
      t("0.0.23-1-4", { result: "INSUFFICIENT_PAYER_BALANCE" }),
      t("0.0.24-1-5", { memo: "faucet", amount: 500 }),
      t("0.0.25-1-6", { account: "0.0.7" }),
      ...spam,
    ], { payee: PAYEE, priceTinybar: PRICE, isRedeemed: (id) => redeemed.has(id), teamAccounts: ["0.0.11768477"] });
    assert.deepEqual([f.servedCalls, f.teamTestCalls, f.externalCalls, f.externalEarnedTinybar], [2, 1, 1, PRICE]);
    assert.deepEqual(f.payments.map((p) => [p.txId, p.served, p.team]),
      [["0.0.21-1-1", true, false], ["0.0.11768477-1-2", true, true], ["0.0.22-1-3", false, false]]);
    assert.equal(f.payments[0].hashscan, "https://hashscan.io/testnet/transaction/1.1");
  });
  it("tags a team-funded payment as team whoever paid the fee, and counts a repeated row once", () => {
    const tx = { result: "SUCCESS", transaction_id: "0.0.8000-1-1", consensus_timestamp: "1.1", memo_base64: Buffer.from("coach-x402:1.a").toString("base64"),
      transfers: [{ account: PAYEE, amount: PRICE }, { account: "0.0.11768477", amount: -PRICE }] };
    const f = summariseFeed([tx, { ...tx }], { payee: PAYEE, priceTinybar: PRICE, isRedeemed: () => true, teamAccounts: ["0.0.11768477"] });
    assert.deepEqual([f.servedCalls, f.externalCalls], [1, 0]);
  });
});

describe("earnings feed: mirror-node load", () => {
  it("makes one mirror request per window however many clients ask, and caches failures too", async () => {
    let calls = 0, fail = false, t = 0;
    const fetchImpl = async () => { calls++; await new Promise((r) => setTimeout(r, 10));
      return fail ? { ok: false, status: 429 } : { ok: true, json: async () => ({ transactions: [] }) }; };
    const feed = createFeed({ config: testConfig(), store: { isRedeemed: () => false }, fetch: fetchImpl, now: () => t });
    await Promise.all(Array.from({ length: 200 }, () => feed()));
    assert.equal(calls, 1);
    t = 10_000; fail = true;
    const results = await Promise.allSettled(Array.from({ length: 100 }, () => feed()));
    assert.ok(results.every((r) => r.status === "rejected"));
    assert.equal(calls, 2);
    t = 15_000;
    await assert.rejects(feed(), /429/);
    assert.equal(calls, 2, "a cached failure is not retried inside the window");
  });
});

describe("rate-limit key", () => {
  it("is the rightmost public, well-formed X-Forwarded-For hop", () => {
    // behind Render + the hub's Caddy: client-injected, then what Render saw, then private proxy hops
    assert.equal(pickClientIp("6.6.6.6, 203.0.113.7, 10.1.2.3", "127.0.0.1"), "203.0.113.7");
    assert.equal(pickClientIp("203.0.113.7, 172.20.0.5, 100.64.1.1", "::1"), "203.0.113.7");
    assert.equal(pickClientIp("203.0.113.7, notanip", "10.9.9.9"), "203.0.113.7");   // junk hops skipped
    assert.equal(pickClientIp("2001:db8::1, fd00::1", "10.9.9.9"), "2001:db8::1");     // IPv6, private ULA skipped
    assert.equal(pickClientIp("", "198.51.100.9"), "198.51.100.9");                  // no header: socket address
    assert.equal(pickClientIp("10.0.0.1, 192.168.1.1", "10.9.9.9"), "10.9.9.9");      // all private: socket address
  });
  it("ignores X-Forwarded-For entirely unless a proxy is trusted", () => {
    const req = { headers: { "x-forwarded-for": "203.0.113.7" }, socket: { remoteAddress: "198.51.100.9" } };
    assert.equal(clientIp(req, false), "198.51.100.9");
    assert.equal(clientIp(req, true), "203.0.113.7");
  });
});
