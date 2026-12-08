// The real HTTP server on an ephemeral port, with a stub mirror node: 402 → pay → retry, end to end.
import assert from "node:assert/strict";
import net from "node:net";
import { after, describe, it } from "node:test";
import { createApp } from "../src/app.mjs";
import { NOW, PAYEE, PRICE, memoB64, proof, quietLog, stubMirror, testConfig, txRecord } from "./helpers.mjs";

const servers = [];
after(() => servers.forEach((s) => s.close()));

async function start({ env = {}, mirror = stubMirror() } = {}) {
  let current = mirror;
  const { server } = createApp(testConfig(env), { fetch: (...a) => current(...a), now: () => NOW + 10, log: quietLog });
  servers.push(server);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    setMirror: (m) => { current = m; },
    get: (path, headers = {}, method = "GET") => fetch(base + path, { headers, method }),
    pay: (txId, extra = {}) => { const p = proof(txId); return fetch(`${base}/api/coach?q=price`, { headers: { "x-payment": p.txId, "x-payment-signature": p.signature, ...extra } }); },
  };
}

describe("HTTP: the x402 flow", () => {
  it("unpaid → 402 with terms; paid with the quoted memo → 200 + X-PAYMENT-RESPONSE; replay → 402", async () => {
    const app = await start();
    const quote = await app.get("/api/coach?q=price");
    assert.equal(quote.status, 402);
    const terms = (await quote.json()).accepts[0];
    assert.equal(terms.payTo, PAYEE);

    app.setMirror(stubMirror({ records: [txRecord({ memo: memoB64(terms.extra.memo) })] }));
    const paid = await app.pay("0.0.9@1.000000001");
    assert.equal(paid.status, 200);
    const body = await paid.json();
    assert.equal(body.source, "template");
    assert.match(body.answer, /price/);
    assert.deepEqual(JSON.parse(paid.headers.get("x-payment-response")),
      { settled: true, network: "hedera-testnet", txId: "0.0.9-1-000000001", paid: PRICE });

    const replay = await app.pay("0.0.9-1-1");
    assert.equal(replay.status, 402);
    const err = await replay.json();
    assert.deepEqual([err.code, err.retryable], ["already_used", false]);
    assert.ok(err.accepts, "a rejection still carries fresh terms");
  });
  it("tells the client when to retry (mirror lag), and serves the call once it appears", async () => {
    const app = await start({ mirror: stubMirror({ records: null }) });
    const early = await app.pay("0.0.9-1-2");
    assert.equal(early.status, 402);
    assert.equal((await early.json()).retryable, true);
    app.setMirror(stubMirror());
    assert.equal((await app.pay("0.0.9-1-2")).status, 200);
  });
  it("answers 502 (retryable) when the mirror node is unreachable, without burning the payment", async () => {
    const app = await start({ mirror: async () => { throw new Error("ECONNREFUSED"); } });
    const r = await app.pay("0.0.9-1-3");
    assert.equal(r.status, 502);
    assert.equal((await r.json()).retryable, true);
    app.setMirror(stubMirror());
    assert.equal((await app.pay("0.0.9-1-3")).status, 200);
  });
  it("HEAD never redeems a payment", async () => {
    const app = await start();
    const p = proof("0.0.9-1-4");
    const head = await app.get("/api/coach", { "x-payment": p.txId, "x-payment-signature": p.signature }, "HEAD");
    assert.equal(head.status, 402);
    assert.equal((await app.pay("0.0.9-1-4")).status, 200);
  });
});

describe("HTTP: rate limit on payment proofs", () => {
  it("limits proofs per IP and ignores a spoofed X-Forwarded-For when no proxy is trusted", async () => {
    const app = await start({ env: { PROOFS_PER_MIN: "2" }, mirror: stubMirror({ records: null }) });
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await app.pay("0.0.9-1-5", { "x-forwarded-for": `10.0.0.${i}` })).status);
    assert.deepEqual(codes, [402, 402, 429]);
  });
  it("uses the rightmost public X-Forwarded-For hop behind a trusted proxy", async () => {
    const app = await start({ env: { PROOFS_PER_MIN: "1", TRUST_PROXY: "1" }, mirror: stubMirror({ records: null }) });
    assert.equal((await app.pay("0.0.9-1-6", { "x-forwarded-for": "1.1.1.1, 10.0.0.2" })).status, 402);
    assert.equal((await app.pay("0.0.9-1-6", { "x-forwarded-for": "9.9.9.9, 1.1.1.1, 172.20.0.5" })).status, 429, "injected left-hand hop ignored");
    assert.equal((await app.pay("0.0.9-1-6", { "x-forwarded-for": "2.2.2.2, 10.0.0.2" })).status, 402, "another client, another bucket");
  });
});

describe("HTTP: robustness and other routes", () => {
  it("survives a malformed Host header (it used to crash the process)", async () => {
    const app = await start();
    const { port } = new URL(app.base);
    const status = await new Promise((resolve, reject) => {
      const s = net.connect(Number(port), "127.0.0.1", () => s.write("GET /healthz HTTP/1.1\r\nHost: a b\r\nConnection: close\r\n\r\n"));
      let data = "";
      s.on("data", (d) => { data += d; });
      s.on("end", () => resolve(data.split(" ")[1]));
      s.on("error", reject);
    });
    assert.ok(["200", "400"].includes(status), status);
    await new Promise((r) => setTimeout(r, 50)); // give an unhandled rejection the chance to crash us
    assert.equal((await app.get("/healthz")).status, 200);
  });
  it("puts a validated X-Forwarded-Prefix in the 402 resource, and ignores an invalid one", async () => {
    const app = await start();
    const resource = async (prefix) => (await (await app.get("/api/coach", prefix ? { "x-forwarded-prefix": prefix } : {})).json()).accepts[0].resource;
    assert.equal(await resource(), "/api/coach");
    assert.equal(await resource("/coach-hedera"), "/coach-hedera/api/coach");
    for (const bad of ["coach", "/a/b", "/x?y", "//evil.example", `/${"a".repeat(41)}`]) assert.equal(await resource(bad), "/api/coach", bad);
  });
  it("serves the landing page, a JSON index, health, 404 and 405", async () => {
    const app = await start();
    const html = await app.get("/", { accept: "text/html" });
    assert.match(html.headers.get("content-type"), /text\/html/);
    assert.match(await html.text(), /Coach x402 on Hedera/);
    assert.equal((await (await app.get("/")).json()).payTo, PAYEE);
    assert.equal((await app.get("/nope")).status, 404);
    const post = await app.get("/api/coach", {}, "POST");
    assert.equal(post.status, 405);
    assert.equal(post.headers.get("allow"), "GET, HEAD");
  });
  it("serves the books page and /api/books, with a 502 rather than zeros when the mirror fails", async () => {
    const app = await start();
    const page = await app.get("/books");
    assert.match(await page.text(), /Coach's books/);
    const b = await (await app.get("/api/books")).json();
    assert.deepEqual([b.account, b.netTinybar], [PAYEE, 0]);
    const down = await start({ mirror: async () => ({ ok: false, status: 503, json: async () => ({}) }) });
    assert.equal((await down.get("/api/books")).status, 502);
  });
  it("redeems a wallet payment with the claim token from the 402 terms", async () => {
    const app = await start();
    const terms = (await (await app.get("/api/coach?q=price")).json()).accepts[0];
    app.setMirror(stubMirror({ records: [txRecord({ memo: memoB64(terms.extra.memo) })] }));
    const claim = (token) => app.get("/api/coach?q=price", { "x-payment": "0.0.9@1.000000077", "x-payment-claim": token });
    assert.equal((await (await claim("0".repeat(32))).json()).code, "bad_claim");
    assert.equal((await claim(terms.extra.claimToken)).status, 200);
  });
  it("/api/feed reports what the mirror shows, cross-checked against redeemed ids", async () => {
    const feedTx = { ...txRecord(), transaction_id: "0.0.21-1-000000001", memo_base64: memoB64("coach-x402:x") };
    const app = await start({ mirror: stubMirror({ feed: [feedTx] }) });
    const f = await (await app.get("/api/feed")).json();
    assert.equal(f.payments.length, 1);
    assert.equal(f.servedCalls, 0);
  });
});
