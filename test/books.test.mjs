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
// Like the real mirror node, every record has its own consensus timestamp.
const row = ({ payer = "0.0.21", memo = "coach-x402:1.a.b", result = "SUCCESS", name = "CRYPTOTRANSFER", ts = NOW, transfers }) => {
  const n = ++seq;
  return { transaction_id: `${payer}-${ts}-${n}`, result, name, memo_base64: b64(memo), consensus_timestamp: `${ts}.${String(n).padStart(9, "0")}`, transfers };
};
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
    const later = (n) => `${NOW}.${String(900_000_000 + n)}`; // child and scheduled records have their own timestamps
    const b = summarise([p, { ...p }, { ...p, nonce: 1, consensus_timestamp: later(1) }, { ...p, transaction_id: "0.0.21-9-9", scheduled: true, consensus_timestamp: later(2) }]);
    assert.equal(b.revenue.outsideTinybar, PRICE);
  });
  it("counts a 'coach-sweep:' outflow as a cost unless it goes to a team account", () => {
    const sweep = (to) => row({ payer: PAYEE, memo: "coach-sweep:x", transfers: [{ account: PAYEE, amount: -1_005 }, { account: to, amount: 1_000 }, { account: "0.0.98", amount: 5 }] });
    assert.equal(summarise([sweep("0.0.4444")]).costs.otherTinybar, 1_005);
    assert.equal(summarise([sweep("0.0.11768477")]).costs.totalTinybar, 5, "only the network fee: the withdrawal itself is excluded");
  });
});

describe("books: records the re-review found hidden", () => {
  it("a failed duplicate listed first does not shadow the SUCCESS record's fee", () => {
    const ok = row({ payer: PAYEE, memo: "", name: "CONSENSUSSUBMITMESSAGE", ts: NOW, transfers: [{ account: PAYEE, amount: -90_000 }, { account: "0.0.98", amount: 90_000 }] });
    const dup = { ...ok, result: "DUPLICATE_TRANSACTION", consensus_timestamp: `${NOW}.000000009`, transfers: [{ account: "0.0.3", amount: -90_000 }, { account: "0.0.98", amount: 90_000 }] };
    assert.equal(summarise([dup, ok]).costs.ledgerTinybar, 90_000);
    const pay = paid("0.0.21");
    assert.equal(summarise([{ ...pay, result: "DUPLICATE_TRANSACTION", consensus_timestamp: `${NOW}.000000009`, transfers: [] }, pay]).revenue.outsideTinybar, PRICE);
  });
  it("a sweep memo excludes only the team's share; the rest of the outflow is a cost", () => {
    const tx = row({ payer: PAYEE, memo: "coach-sweep:x", transfers: [{ account: PAYEE, amount: -19_900_000_005 }, { account: "0.0.11768477", amount: 10_000_000_000 }, { account: "0.0.4444", amount: 9_900_000_000 }, { account: "0.0.98", amount: 5 }] });
    const b = summarise([tx]);
    assert.equal(b.costs.otherTinybar, 9_900_000_005);
    const cost = b.rows.find((r) => r.kind === "cost");
    assert.equal(cost.to, "0.0.4444");
    assert.equal(b.rows.find((r) => r.kind === "excluded").amount, 10_000_000_000);
  });
  it("a team-to-team shuffle inside a sweep cannot hide Coach's payment to an outsider", () => {
    const T1 = "0.0.11768477", T2 = "0.0.11768478";
    const tx = row({ payer: PAYEE, memo: "coach-sweep:x", transfers: [{ account: PAYEE, amount: -100_000_000_005 }, { account: "0.0.4444", amount: 100_000_000_000 },
      { account: T1, amount: -100_000_000_000 }, { account: T2, amount: 100_000_000_000 }, { account: "0.0.98", amount: 5 }] });
    const b = summarise([tx], { teamAccounts: [T1, T2] });
    assert.equal(b.costs.otherTinybar, 100_000_000_005);
    assert.equal(b.rows.filter((r) => r.kind === "excluded").length, 0);
    // A team account paying out in the same sweep never inflates Coach's cost beyond what Coach lost.
    const net = row({ payer: PAYEE, memo: "coach-sweep:x", transfers: [{ account: PAYEE, amount: -1_005 }, { account: "0.0.4444", amount: 1_500 }, { account: T1, amount: -500 }, { account: "0.0.98", amount: 5 }] });
    assert.equal(summarise([net], { teamAccounts: [T1, T2] }).costs.totalTinybar, 1_005);
  });
  it("a team credit funded from elsewhere (another signer, a staking reward) cannot hide Coach's payment", () => {
    const A = "0.0.11768477";
    const funded = row({ payer: PAYEE, memo: "coach-sweep:x", transfers: [{ account: PAYEE, amount: -105 }, { account: "0.0.4444", amount: 100 },
      { account: "0.0.5555", amount: -100 }, { account: A, amount: 100 }, { account: "0.0.98", amount: 5 }] });
    const reward = row({ payer: PAYEE, memo: "coach-sweep:x", transfers: [{ account: PAYEE, amount: -105 }, { account: "0.0.4444", amount: 100 },
      { account: "0.0.800", amount: -100 }, { account: A, amount: 100 }, { account: "0.0.98", amount: 5 }] });
    for (const tx of [funded, reward]) {
      const b = summarise([tx]);
      assert.deepEqual([b.costs.totalTinybar, b.rows.filter((r) => r.kind === "excluded").length], [105, 0]);
    }
    // A genuine sweep with its fee still excludes the withdrawal and counts only the fee.
    const real = row({ payer: PAYEE, memo: "coach-sweep:x", transfers: [{ account: PAYEE, amount: -105 }, { account: A, amount: 100 }, { account: "0.0.98", amount: 5 }] });
    assert.equal(summarise([real]).costs.totalTinybar, 5);
  });
  it("with a legacy fee split, 0.0.800's fee share netted against a reward is still a cost", () => {
    const A = "0.0.11768477";
    // Coach sweeps 1000 to A and pays a 100 fee (node 50, 0.0.98 30, 0.0.800 20); 0.0.800 also pays Coach a 30 reward.
    const tx = { ...row({ payer: PAYEE, memo: "coach-sweep:x", transfers: [{ account: PAYEE, amount: -1_070 }, { account: A, amount: 1_000 },
      { account: "0.0.3", amount: 50 }, { account: "0.0.98", amount: 30 }, { account: "0.0.800", amount: -10 }] }),
    staking_reward_transfers: [{ account: PAYEE, amount: 30 }] };
    const b = summarise([tx]);
    assert.deepEqual([b.costs.totalTinybar, b.rows.find((r) => r.kind === "excluded").amount], [100, 1_000]);
  });
  it("excludes nothing from a sweep whose transfer list is not provably well formed", () => {
    const A = "0.0.11768477";
    const missing = row({ payer: PAYEE, memo: "coach-sweep:x", transfers: [{ account: PAYEE, amount: -1_600 }, { account: A, amount: 1_000 }, { account: "0.0.4444" }, { account: "0.0.98", amount: 100 }] });
    const unbalanced = row({ payer: PAYEE, memo: "coach-sweep:x", transfers: [{ account: PAYEE, amount: -1_600 }, { account: A, amount: 1_000 }] });
    const badReward = { ...row({ payer: PAYEE, memo: "coach-sweep:x", transfers: [{ account: PAYEE, amount: -1_005 }, { account: A, amount: 1_000 }, { account: "0.0.98", amount: 5 }] }),
      staking_reward_transfers: [{ account: A, amount: -50 }] };
    const fractional = row({ payer: PAYEE, memo: "coach-sweep:x", transfers: [{ account: PAYEE, amount: -1_600 }, { account: A, amount: 1_599.5 }, { account: "0.0.4444", amount: 0.5 }] }); // sums to zero
    for (const tx of [missing, unbalanced, fractional]) assert.equal(summarise([tx]).costs.totalTinybar, 1_600);
    // Exact total -1, but a float sum rounds it to 0 in this order.
    const big = 2 ** 53;
    const rounding = row({ payer: PAYEE, memo: "coach-sweep:x", transfers: [{ account: PAYEE, amount: -3 }, { account: "0.0.4444", amount: 1 },
      { account: "0.0.5555", amount: -(big - 1) }, { account: A, amount: 2 }, { account: "0.0.11768478", amount: big - 2 }] });
    assert.equal(summarise([rounding], { teamAccounts: [A, "0.0.11768478"] }).costs.totalTinybar, 3);
    assert.equal(summarise([badReward]).costs.totalTinybar, 1_005);
  });
  it("nets Coach's own split entries before applying the sweep rule", () => {
    const tx = row({ payer: PAYEE, memo: "coach-sweep:x", transfers: [{ account: PAYEE, amount: -1_105 }, { account: PAYEE, amount: 100 }, { account: "0.0.11768477", amount: 1_000 }, { account: "0.0.98", amount: 5 }] });
    assert.equal(summarise([tx]).costs.totalTinybar, 5);
  });
  it("names the team account on a withdrawal row, and the real recipient on a cost row outside sweeps", () => {
    const sweep = row({ payer: PAYEE, memo: "coach-sweep:x", transfers: [{ account: PAYEE, amount: -3_000_000_005 }, { account: "0.0.11768477", amount: 1_000_000_000 }, { account: "0.0.4444", amount: 2_000_000_000 }, { account: "0.0.98", amount: 5 }] });
    assert.equal(summarise([sweep]).rows.find((r) => r.kind === "excluded").to, "0.0.11768477");
    const plain = row({ payer: PAYEE, memo: "", transfers: [{ account: PAYEE, amount: -1_005 }, { account: "0.0.11768477", amount: 1_000 }, { account: "0.0.98", amount: 5 }] });
    assert.equal(summarise([plain]).rows[0].to, "0.0.11768477");
  });
  it("a scheduled execution that moves Coach's HBAR out is a cost; one moving HBAR in is never revenue", () => {
    const out = row({ payer: PAYEE, memo: "", transfers: [{ account: PAYEE, amount: -5_000_000_000 }, { account: "0.0.4444", amount: 5_000_000_000 }] });
    assert.equal(summarise([{ ...out, scheduled: true }]).costs.totalTinybar, 5_000_000_000);
    const pay = paid("0.0.21");
    const b = summarise([{ ...pay, scheduled: true }]);
    assert.deepEqual([b.revenue.outsideTinybar, b.rows[0].reason], [0, "scheduled transfer"]);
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
    assert.deepEqual([b.costs.ledgerTinybar, b.costs.otherTinybar, b.costs.inputTinybar], [100, 200, 250]); // other includes the sweep's fee
    assert.equal(b.costs.totalTinybar, 550);
    assert.equal(b.rows.filter((r) => r.failed).length, 1, "the failed submit still cost its fee");
    const w = b.rows.find((r) => r.kind === "excluded");
    assert.deepEqual([w.reason, w.to, w.amount], ["withdrawal to owner", "0.0.11768477", 9_000]);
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
