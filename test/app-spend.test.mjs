// The HTTP server with spending switched on: a paid call buys its input from a stub x402 seller, the price
// adapts to the input's cost, and the server degrades (frugal) or stops quoting (shutdown) as money runs low.
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { createApp } from "../src/app.mjs";
import { parsePrivateKey } from "../src/wallet.mjs";
import { NOW, PAYEE, memoB64, nonceAt, proof, quietLog, stubMirror, testConfig, txRecord } from "./helpers.mjs";

const SELLER = "0.0.11716689";
const HBAR = 100_000_000;
const servers = [];
after(() => servers.forEach((s) => s.close()));

const fakeScheme = { scheme: "exact", createPaymentPayload: async (x402Version, req) => ({ x402Version, payload: { transaction: `tx-${req.amount}` } }) };

async function start({ balance = 5 * HBAR, sellerAmount = "6160041", env = {}, scheme = fakeScheme, ledger = null } = {}) {
  let mirror = stubMirror();
  const sellerCalls = [];
  const fetchImpl = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://seller.test")) {
      const req = new Request(input, init);
      const paid = req.headers.has("payment-signature");
      sellerCalls.push(paid);
      if (!paid) return new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": encodePaymentRequiredHeader({ x402Version: 2, error: "pay", resource: { url, description: "", mimeType: "" },
        accepts: [{ scheme: "exact", network: "hedera:testnet", asset: "0.0.0", payTo: SELLER, amount: sellerAmount, maxTimeoutSeconds: 300, extra: { feePayer: "0.0.7162784" } }] }) } });
      return new Response(JSON.stringify({ choices: [{ message: { content: "Bought answer." } }] }), { status: 200,
        headers: { "PAYMENT-RESPONSE": encodePaymentResponseHeader({ success: true, transaction: "0.0.7162784@1.2", network: "hedera:testnet" }) } });
    }
    if (url.includes(`/api/v1/accounts/${PAYEE}?`)) { // Coach's own balance; payer keys come from the stub mirror
      return { ok: true, status: 200, json: async () => ({ balance: { balance }, key: { _type: "ECDSA_SECP256K1", key: "" } }) };
    }
    return mirror(input, init);
  };
  const config = testConfig({ PRICE_TINYBARS: "10000000", INPUT_SELLERS: SELLER, INPUT_URL: "https://seller.test/v1/chat", ...env });
  const { server } = createApp(config, { fetch: fetchImpl, now: () => NOW + 10, log: quietLog, scheme, ledger });
  servers.push(server);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (path, headers = {}) => fetch(base + path, { headers });
  return {
    get, sellerCalls, base, setMirror: (m) => { mirror = m; },
    // Quote, then pay that quote in full from 0.0.9 and redeem it.
    async payFor(txId, amount) {
      const terms = (await (await get("/api/coach?q=price")).json()).accepts[0];
      mirror = stubMirror({ records: [txRecord({ memo: memoB64(terms.extra.memo), amount: amount ?? Number(terms.maxAmountRequired) })] });
      const p = proof(txId);
      return { terms, res: await get("/api/coach?q=price", { "x-payment": p.txId, "x-payment-signature": p.signature }) };
    },
  };
}

describe("HTTP with spending on", () => {
  it("a paid call buys its input and says so; the books-facing status records the spend", async () => {
    const app = await start();
    const { res } = await app.payFor("0.0.9-1-300");
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.source, "x402:nvidia/nemotron-3.5-bolt");
    assert.deepEqual(body.input, { txId: "0.0.7162784@1.2", settled: true, tinybar: 6_160_041, seller: SELLER });
    const s = await (await app.get("/api/status")).json();
    assert.equal(s.mode, "active");
    assert.equal(s.spend.spentTinybar, 6_160_041);
    assert.equal(JSON.stringify(s).includes("coachKey"), false);
  });
  it("raises its price when the input gets dearer, and the raised quote must be paid", async () => {
    const app = await start({ sellerAmount: "9000000", env: { SPEND_MAX_PER_CALL_TINYBAR: "20000000" } });
    await app.payFor("0.0.9-1-301");                                  // first call observes the 9M input cost
    const { terms, res } = await app.payFor("0.0.9-1-302");
    assert.equal(terms.maxAmountRequired, String(Math.ceil((9_000_000 + 1_000_000) * 1.3)));
    assert.equal(res.status, 200);
    const short = await app.payFor("0.0.9-1-303", 10_000_000);       // paying only the old floor price
    assert.equal((await short.res.json()).code, "underpaid");
  });
  it("never buys at a loss: an input dearer than the call earned is skipped and the fallback answers", async () => {
    // input 9.5M + 1M ledger overhead > the 10M the call earns (price capped at 0.1 HBAR)
    const app = await start({ sellerAmount: "9500000", env: { PRICE_MAX_TINYBARS: "10000000", SPEND_MAX_PER_CALL_TINYBAR: "20000000" } });
    for (const id of ["0.0.9-1-304", "0.0.9-1-305"]) {
      const { res } = await app.payFor(id);
      assert.equal(res.status, 200);
      assert.equal((await res.json()).source, "template");
    }
    assert.ok(app.sellerCalls.length >= 2, "the seller was asked for terms");
    assert.equal(app.sellerCalls.filter(Boolean).length, 0, "but never paid");
  });
});

describe("HTTP: every paid call is entered in the ledger", () => {
  it("records revenue, the input bought, the price and the source; team payers are marked", async () => {
    const entries = [];
    const ledger = { record: (e) => entries.push(e), status: () => ({ published: entries.length }) };
    const app = await start({ ledger, env: { TEAM_ACCOUNTS: "0.0.4009" } });
    await app.payFor("0.0.4009-1-320");
    assert.equal(entries.length, 1);
    const e = entries[0];
    assert.deepEqual(e.revenue, { tx: "0.0.4009-1-000000320", payer: "0.0.4009", tinybar: 10_000_000, team: true });
    assert.deepEqual(e.input, { tx: "0.0.7162784@1.2", tinybar: 6_160_041, seller: SELLER });
    assert.deepEqual([e.type, e.price, e.source], ["call", 10_000_000, "x402:nvidia/nemotron-3.5-bolt"]);
    assert.equal((await (await app.get("/api/status")).json()).ledger.published, 1);
  });
});

describe("HTTP: ledger entries agree with the books (re-review findings)", () => {
  const redeem = async (app, txId, transfers) => {
    app.setMirror(stubMirror({ records: [txRecord({ memo: memoB64(`coach-x402:${nonceAt(NOW, { price: 10_000_000 })}`), amount: 10_000_000, ...(transfers && { transfers }) })] }));
    const p = proof(txId);
    return fetch(`${app.base}/api/coach?q=x`, { headers: { "x-payment": p.txId, "x-payment-signature": p.signature } });
  };
  it("marks an entry 'team' when a team account is debited, even if an outsider paid the fee", async () => {
    const entries = [];
    const app = await start({ ledger: { record: (e) => entries.push(e), status: () => ({}) }, env: { TEAM_ACCOUNTS: "0.0.7777" } });
    const res = await redeem(app, "0.0.9-1-340", [{ account: "0.0.5005", amount: 10_000_000 }, { account: "0.0.7777", amount: -10_000_000 }, { account: "0.0.9", amount: -5 }]);
    assert.equal(res.status, 200);
    assert.equal(entries[0].revenue.team, true);
  });
  it("still records a call it serves while paused: only a low balance stops ledger fees", async () => {
    const entries = [];
    const app = await start({ env: { PAUSED: "1" }, ledger: { record: (e) => entries.push(e), status: () => ({}) } });
    const res = await redeem(app, "0.0.9-1-350");
    assert.equal(res.status, 200);
    assert.equal(entries.length, 1);
    assert.equal(app.sellerCalls.length, 0);
  });
});

describe("HTTP: frugal and shutdown modes", () => {
  it("frugal near the reserve floor: still sells, at the floor price, without buying", async () => {
    const app = await start({ balance: HBAR + 1 });
    const s = await (await app.get("/api/status")).json();
    assert.equal(s.mode, "frugal");
    const { res } = await app.payFor("0.0.9-1-310");
    assert.equal((await res.json()).source, "template");
    assert.equal(app.sellerCalls.length, 0);
  });
  it("without a key: frugal, never 'active'", async () => {
    const app = await start({ scheme: null });
    assert.deepEqual((await (await app.get("/api/status")).json()).reason, "no spending key configured");
  });
  it("shutdown below the hard floor or when paused: no new quotes (503), but a quoted payment is still honoured", async () => {
    const low = await start({ balance: 19_999_999 });
    const r = await low.get("/api/coach?q=x");
    assert.equal(r.status, 503);
    assert.equal(r.headers.get("retry-after"), "3600");
    assert.equal((await r.json()).paused, true);
    assert.equal((await (await start({ env: { PAUSED: "1" } })).get("/api/coach")).status, 503);

    // A payment quoted before the shutdown is still honoured, but no ledger fee is spent below the hard floor.
    const entries = [];
    const down = await start({ balance: 19_999_999, ledger: { record: (e) => entries.push(e), status: () => ({}) } });
    down.setMirror(stubMirror({ records: [txRecord({ memo: memoB64(`coach-x402:${nonceAt(NOW, { price: 10_000_000 })}`), amount: 10_000_000 })] }));
    const p = proof("0.0.9-1-330");
    const fetched = await fetch(`${down.base}/api/coach?q=x`, { headers: { "x-payment": p.txId, "x-payment-signature": p.signature } });
    assert.equal(fetched.status, 200);
    assert.equal((await fetched.json()).source, "template");
    assert.equal(entries.length, 0);
  });
  it("marks every /api/coach response no-store: the 402 carries a private claim token", async () => {
    const app = await start();
    assert.equal((await app.get("/api/coach")).headers.get("cache-control"), "no-store");
  });
});

describe("wallet key parsing", () => {
  it("accepts DER and raw-hex ECDSA keys, and rejects anything else without echoing it", async () => {
    const { PrivateKey } = await import("@x402/hedera");
    const k = PrivateKey.generateECDSA();
    assert.equal(parsePrivateKey(k.toStringDer()).publicKey.toStringRaw(), k.publicKey.toStringRaw());
    assert.equal(parsePrivateKey(`0x${k.toStringRaw()}`).publicKey.toStringRaw(), k.publicKey.toStringRaw());
    const secretish = "not-a-key-but-secret-1234";
    assert.throws(() => parsePrivateKey(secretish), (e) => !e.message.includes(secretish));
  });
});

describe("identity (ERC-8004)", () => {
  it("serves a registration-v1 file, and names the on-chain registration in it and in the 402 terms once registered", async () => {
    const app = await start({ env: { PUBLIC_URL: "https://hub.example/coach-hedera/", AGENT_ID: "232", LEDGER_TOPIC_ID: "0.0.4242" } });
    const r = await app.get("/.well-known/agent-registration.json");
    assert.equal(r.headers.get("access-control-allow-origin"), "*");
    const f = await r.json();
    assert.equal(f.type, "https://eips.ethereum.org/EIPS/eip-8004#registration-v1");
    assert.deepEqual(f.registrations, [{ agentId: 232, agentRegistry: "eip155:296:0x8004A818BFB912233c491871b3d84c89A494BD9e" }]);
    assert.equal(f.services.find((s) => s.name === "x402").endpoint, "https://hub.example/coach-hedera/api/coach");
    assert.equal(f.services.find((s) => s.name === "hcs-ledger").endpoint, "hedera:testnet:0.0.4242");
    const terms = (await (await app.get("/api/coach")).json()).accepts[0];
    assert.deepEqual(terms.extra.erc8004, { registry: "eip155:296:0x8004A818BFB912233c491871b3d84c89A494BD9e", agentId: "232" });
  });
  it("claims no registration before there is one, and rejects a non-https PUBLIC_URL", async () => {
    const f = await (await (await start()).get("/.well-known/agent-registration.json")).json();
    assert.deepEqual(f.registrations, []);
    assert.throws(() => testConfig({ PUBLIC_URL: "http://plain.example" }), /PUBLIC_URL/);
  });
});
