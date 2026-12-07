// The public books: every number is rebuilt from mirror-node rows, and each counting rule is pinned here.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createBooks, summariseBooks } from "../src/books.mjs";
import { NOW, PAYEE, PRICE, testConfig } from "./helpers.mjs";

const SELLER = "0.0.11716689";
const FACILITATOR = "0.0.7162784";
const b64 = (s) => Buffer.from(s).toString("base64");
let seq = 0;
// One mirror-node row touching Coach's account (PAYEE).
const row = ({ payer = "0.0.21", memo = "coach-x402:1.a.b", result = "SUCCESS", name = "CRYPTOTRANSFER", ts = NOW, transfers }) => ({
  transaction_id: `${payer}-${ts}-${++seq}`, result, name, memo_base64: b64(memo), consensus_timestamp: `${ts}.000000001`,
  transfers,
});
const paid = (payer, amount = PRICE, extra = {}) => row({ payer, ...extra, transfers: [{ account: PAYEE, amount }, { account: payer, amount: -amount - 5 }, { account: "0.0.3", amount: 5 }] });

const summarise = (txs, opts = {}) => summariseBooks(txs, {
  account: PAYEE, priceTinybar: PRICE, teamAccounts: ["0.0.11768477"], inputSellers: [SELLER],
  isRedeemed: () => true, balanceTinybar: 10_000, nowS: NOW + 86_400, complete: true, ...opts,
});

describe("books: revenue", () => {
  it("counts redeemed full-price payments from outside accounts, and lists team payments without counting them", () => {
    const b = summarise([paid("0.0.21"), paid("0.0.22"), paid("0.0.21"), paid("0.0.11768477")]);
    assert.deepEqual(b.revenue, { outsideTinybar: 3 * PRICE, outsideCalls: 3, outsidePayers: 2, teamTinybar: PRICE, teamCalls: 1 });
    assert.equal(b.rows.filter((r) => r.kind === "revenue").length, 4);
  });
  it("excludes unredeemed, below-price, failed, look-alike and memo-less inflows", () => {
    const unredeemed = paid("0.0.30");
    const b = summarise([
      unredeemed,
      paid("0.0.31", PRICE - 1),
      paid("0.0.32", PRICE, { result: "INSUFFICIENT_PAYER_BALANCE" }),
      paid("0.0.11768477", 5_000, { memo: "" }),          // team funding
      paid("0.0.33", 5_000, { memo: "airdrop" }),          // unsolicited
    ], { isRedeemed: (id) => id !== unredeemed.transaction_id });
    assert.equal(b.revenue.outsideTinybar, 0);
    assert.deepEqual(b.rows.map((r) => r.reason), ["paid, not redeemed here", "below the price", "funding", "unsolicited transfer"]);
  });
});

describe("books: attribution and double counting (review findings)", () => {
  it("is team revenue when a team account is debited, even if someone else paid the fee", () => {
    const sponsored = row({ payer: "0.0.8000", transfers: [{ account: PAYEE, amount: PRICE }, { account: "0.0.11768477", amount: -PRICE }, { account: "0.0.8000", amount: -5 }] });
    assert.deepEqual(summarise([sponsored]).revenue.outsideCalls, 0);
  });
  it("counts each transaction once, and only its parent record", () => {
    const p = paid("0.0.21");
    const b = summarise([p, { ...p }, { ...p, nonce: 1 }, { ...p, transaction_id: "0.0.21-9-9", scheduled: true }]);
    assert.equal(b.revenue.outsideTinybar, PRICE);
  });
  it("counts a 'coach-sweep:' outflow as a cost unless it goes to a team account", () => {
    const sweep = (to) => row({ payer: PAYEE, memo: "coach-sweep:x", transfers: [{ account: PAYEE, amount: -1_005 }, { account: to, amount: 1_000 }, { account: "0.0.98", amount: 5 }] });
    assert.equal(summarise([sweep("0.0.4444")]).costs.otherTinybar, 1_005);
    assert.equal(summarise([sweep("0.0.11768477")]).costs.totalTinybar, 0);
  });
});

describe("books: costs", () => {
  it("counts an x402 purchase paid through a facilitator as an input (the facilitator pays the fee)", () => {
    const buy = row({ payer: FACILITATOR, memo: "", transfers: [{ account: PAYEE, amount: -61 }, { account: SELLER, amount: 61 },
      { account: FACILITATOR, amount: -7 }, { account: "0.0.98", amount: 7 }] });
    const b = summarise([buy]);
    assert.deepEqual([b.costs.totalTinybar, b.costs.inputTinybar], [61, 61]);
    assert.equal(b.rows[0].to, SELLER);
  });
  it("names the seller as counterparty even when a node fee credit is larger than the purchase", () => {
    const buy = row({ payer: PAYEE, memo: "", transfers: [{ account: PAYEE, amount: -261 }, { account: SELLER, amount: 61 }, { account: "0.0.3", amount: 200 }] });
    const b = summarise([buy]);
    assert.deepEqual([b.rows[0].to, b.rows[0].category, b.costs.inputTinybar], [SELLER, "input", 261]);
  });
  it("counts HCS ledger fees, other outflows, and fees on failed transactions; excludes withdrawals", () => {
    const fee = (memo, name, result = "SUCCESS", extra = []) => row({ payer: PAYEE, memo, name, result,
      transfers: [{ account: PAYEE, amount: -50 - extra.reduce((s, t) => s + t.amount, 0) }, { account: "0.0.98", amount: 50 }, ...extra] });
    const b = summarise([
      fee("", "CONSENSUSSUBMITMESSAGE"),
      fee("", "CONSENSUSSUBMITMESSAGE", "INVALID_TOPIC_ID"),
      fee("tip", "CRYPTOTRANSFER", "SUCCESS", [{ account: "0.0.4444", amount: 100 }]),
      fee("coach-spend:gemini", "CRYPTOTRANSFER", "SUCCESS", [{ account: "0.0.5555", amount: 200 }]),
      fee("coach-sweep:owner", "CRYPTOTRANSFER", "SUCCESS", [{ account: "0.0.11768477", amount: 9_000 }]),
    ]);
    assert.deepEqual([b.costs.ledgerTinybar, b.costs.otherTinybar, b.costs.inputTinybar], [100, 150, 250]);
    assert.equal(b.costs.totalTinybar, 500);
    assert.equal(b.rows.filter((r) => r.failed).length, 1, "the failed submit still cost its fee");
    assert.deepEqual(b.rows.at(-1), { ...b.rows.at(-1), kind: "excluded", reason: "withdrawal to owner", to: "0.0.11768477" });
  });
});

describe("books: net and runway", () => {
  it("net is outside revenue minus costs; runway is balance over average daily cost", () => {
    const buy = row({ payer: FACILITATOR, memo: "", ts: NOW, transfers: [{ account: PAYEE, amount: -1_000 }, { account: SELLER, amount: 1_000 }] });
    const b = summarise([paid("0.0.21", PRICE, { ts: NOW }), paid("0.0.11768477"), buy], { nowS: NOW + 2 * 86_400 });
    assert.equal(b.netTinybar, PRICE - 1_000);
    assert.equal(b.window.days, 2);
    assert.equal(b.runwayDays, 20); // 10,000 / (1,000 / 2 days)
  });
  it("has no runway figure without costs or a balance, and a one-day floor on the window", () => {
    assert.equal(summarise([paid("0.0.21")]).runwayDays, null);
    assert.equal(summarise([], { balanceTinybar: null }).runwayDays, null);
    assert.equal(summarise([paid("0.0.21", PRICE, { ts: NOW + 86_000 })]).window.days, 1);
  });
});

describe("books: mirror-node loading", () => {
  it("follows pagination, reads the balance, says when history is truncated, and coalesces requests", async () => {
    const urls = [];
    let pages = 0;
    const fetchImpl = async (url) => {
      urls.push(url);
      if (url.includes("/accounts/")) return { ok: true, json: async () => ({ balance: { balance: 777 }, created_timestamp: "100.0" }) };
      pages++;
      return { ok: true, json: async () => ({ transactions: [paid("0.0.21")], links: { next: `/api/v1/transactions?account.id=${PAYEE}&timestamp=lt:${1000 - pages}.5` } }) };
    };
    const books = createBooks({ config: testConfig(), store: { isRedeemed: () => true }, fetch: fetchImpl, now: () => (NOW + 10) * 1000 });
    const [b] = await Promise.all([books(), books(), books()]);
    assert.equal(pages, 10, "stops at MAX_PAGES");
    assert.equal(b.window.complete, false);
    assert.equal(b.revenue.outsideCalls, 10);
    assert.equal(b.balanceTinybar, 777);
    assert.equal(urls.filter((u) => u.includes("/accounts/")).length, 1, "three callers, one load");
    assert.match(urls[2], /timestamp=lt:999\.5$/);
  });
  it("stops paging at the account's creation time and calls that complete, despite the mirror's next link", async () => {
    let pages = 0;
    const fetchImpl = async (url) => {
      if (url.includes("/accounts/")) return { ok: true, json: async () => ({ balance: { balance: 1 }, created_timestamp: "500.000000000" }) };
      pages++;
      const lt = pages === 1 ? "900.0" : "499.999999999"; // the second page reaches back past creation
      return { ok: true, json: async () => ({ transactions: pages === 1 ? [paid("0.0.21")] : [], links: { next: `/api/v1/transactions?timestamp=lt:${lt}` } }) };
    };
    const b = await createBooks({ config: testConfig(), store: { isRedeemed: () => true }, fetch: fetchImpl })();
    assert.equal(pages, 2);
    assert.equal(b.window.complete, true);
  });
  it("surfaces a mirror failure instead of reporting zeros", async () => {
    const books = createBooks({ config: testConfig(), store: { isRedeemed: () => true }, fetch: async () => ({ ok: false, status: 503 }) });
    await assert.rejects(books(), /503/);
  });
});
