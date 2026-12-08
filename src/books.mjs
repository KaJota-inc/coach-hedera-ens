// Coach's books: a profit-and-loss statement derived only from the public mirror-node history of Coach's own
// account, so anyone can audit every row on HashScan. Nothing here is self-reported.
//
// Counting rules (stated on the page too):
//   revenue   a SUCCESS transfer into Coach, memo "coach-x402:…", at least the price, that this server REDEEMED
//             (served a call for). Split by payer: outside accounts count; the team's own accounts are shown but
//             never counted, since paying yourself is not revenue.
//   costs     every transaction that took HBAR out of Coach's account: inputs it bought (paid to a configured
//             INPUT_SELLERS account, or with a "coach-spend:" memo), ledger messages on HCS, and the network fees
//             on all of them, failed transactions included. A purchase through an x402 facilitator has the
//             facilitator as fee payer and no Coach memo, hence the counterparty rule.
//   excluded  capital in (funding without a Coach memo), withdrawals to the owner ("coach-sweep:" memo), paid
//             but unredeemed transfers, and anything below the price. Listed, never counted.
//   net       outside revenue minus costs.     runway   balance / average daily cost over the window.
import { coalesced } from "./coalesce.mjs";
import { MEMO_PREFIX, NETWORK, SPEND_MEMO_PREFIX, SWEEP_MEMO_PREFIX } from "./config.mjs";
import { netTinybarTo } from "./payments.mjs";
import { hashscanTxUrl, payerOf } from "./txid.mjs";

const LEGACY_MEMO = "coach-x402"; // the pre-nonce memo of the first recorded paid call
const LEDGER_TYPES = new Set(["CONSENSUSSUBMITMESSAGE", "CONSENSUSCREATETOPIC", "CONSENSUSUPDATETOPIC"]);
const DAY_S = 86_400;
const MAX_PAGES = 10; // 1,000 transactions; beyond that the window says how far back it reaches
const CACHE_MS = 30_000;

// Who received the outflow: the largest credit, ignoring node and fee-collection accounts (0.0.1–0.0.999) and,
// when given, the accounts in `skip`.
const counterpartyOf = (tx, account, skip = new Set()) => {
  const credits = new Map();
  for (const t of tx.transfers ?? []) {
    if (t.account === account || skip.has(t.account) || t.amount <= 0 || Number(String(t.account).split(".")[2]) < 1000) continue;
    credits.set(t.account, (credits.get(t.account) ?? 0) + t.amount);
  }
  return [...credits].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
};
// "Team" if the fee payer OR any debited account is the team's: a team account funding a transfer someone else
// submits is still the team paying itself.
const isTeam = (tx, payer, team) => team.has(payer) || (tx.transfers ?? []).some((t) => t.amount < 0 && team.has(t.account));
// A sweep's transfers, one entry per account, with each staking reward moved off its recipient and back onto
// 0.0.800, so 0.0.800's own fee share shows as the credit it is. null unless every amount is a safe integer
// and the list sums to zero: the sweep rule's bound depends on it.
const REWARD_ACCOUNT = "0.0.800";
function sweepTransfers(tx) {
  const list = tx.transfers ?? [];
  const rewards = tx.staking_reward_transfers ?? [];
  // Summed exactly (BigInt): near 2^53 a float sum can round a non-zero total to 0.
  if (!list.every((t) => Number.isSafeInteger(t.amount)) || list.reduce((x, t) => x + BigInt(t.amount), 0n) !== 0n) return null;
  if (!rewards.every((r) => Number.isSafeInteger(r.amount) && r.amount >= 0)) return null;
  const amounts = new Map();
  const add = (account, amount) => amounts.set(account, (amounts.get(account) ?? 0) + amount);
  for (const t of list) add(t.account, t.amount);
  for (const r of rewards) { add(r.account, -r.amount); add(REWARD_ACCOUNT, r.amount); }
  return [...amounts].map(([account, amount]) => ({ account, amount }));
}
const memoOf = (tx) => Buffer.from(tx.memo_base64 ?? "", "base64").toString("utf8");
const seconds = (ts) => Number(String(ts).split(".")[0]);

// Every row a record yields (an array: a sweep can be part withdrawal, part cost).
function classify(tx, { account, priceTinybar, isRedeemed, team, sellers }) {
  const net = netTinybarTo(account, tx);
  const memo = memoOf(tx);
  const payer = payerOf(tx.transaction_id);
  const base = { txId: tx.transaction_id, payer, memo, consensusTimestamp: tx.consensus_timestamp, hashscan: hashscanTxUrl(tx.consensus_timestamp) };
  if (net < 0) {
    let out = -net;
    const rows = [];
    // A sweep memo excludes only money that provably reached the team. A netted transfer list cannot say whose
    // HBAR went where, so assume the worst: Coach's outflow first covers every non-team credit (outsiders, fees,
    // staking accounts, anything), and only the rest counts as a withdrawal. So neither a team-to-team shuffle
    // nor a team credit funded from elsewhere (another signer, a staking reward) can hide a payment to anyone
    // else. On the normalised list (see sweepTransfers) amounts sum to zero and Coach's entry is -out, so
    // out - others = the team's net gain + other debits <= the team's net gain. A list that is not provably
    // well formed excludes nothing: the whole outflow is a cost.
    const sweep = memo.startsWith(SWEEP_MEMO_PREFIX);
    if (sweep) {
      const list = sweepTransfers(tx) ?? [];
      const others = list.filter((t) => t.amount > 0 && !team.has(t.account)).reduce((x, t) => x + t.amount, 0); // Coach's entry is negative here
      const toTeam = list.length ? Math.max(0, out - others) : 0;
      const teamTo = list.filter((t) => t.amount > 0 && team.has(t.account)).sort((a, b) => b.amount - a.amount)[0]?.account ?? null;
      if (toTeam > 0) rows.push({ ...base, to: teamTo, kind: "excluded", reason: "withdrawal to owner", amount: toTeam });
      out -= toTeam;
      if (out === 0) return rows;
    }
    const to = counterpartyOf(tx, account, sweep ? team : undefined);
    const category = sellers.has(to) || memo.startsWith(SPEND_MEMO_PREFIX) ? "input" : LEDGER_TYPES.has(tx.name) ? "ledger" : "other";
    return [...rows, { ...base, to, kind: "cost", category, amount: out, failed: tx.result !== "SUCCESS" }];
  }
  if (net === 0 || tx.result !== "SUCCESS") return [];
  // A scheduled execution moves real money but is never a redeemable payment (verification judges parents only).
  if (tx.scheduled) return [{ ...base, kind: "excluded", reason: "scheduled transfer", amount: net }];
  if (!memo.startsWith(LEGACY_MEMO)) return [{ ...base, kind: "excluded", reason: isTeam(tx, payer, team) ? "funding" : "unsolicited transfer", amount: net }];
  if (net < priceTinybar) return [{ ...base, kind: "excluded", reason: "below the price", amount: net }];
  if (!isRedeemed(tx.transaction_id)) return [{ ...base, kind: "excluded", reason: "paid, not redeemed here", amount: net }];
  return [{ ...base, kind: "revenue", outside: !isTeam(tx, payer, team), amount: net }];
}

export function summariseBooks(transactions, { account, priceTinybar, isRedeemed, teamAccounts, inputSellers = [], balanceTinybar, nowS, complete }) {
  const team = new Set(teamAccounts);
  const sellers = new Set(inputSellers);
  // Each consensus record once: a repeated row (overlapping pages) must not count twice, but distinct records
  // sharing a transaction id are distinct money. A DUPLICATE_TRANSACTION record must not shadow the SUCCESS one,
  // and a scheduled execution is the record that actually moves the HBAR. Child (nonce > 0) records are dropped,
  // matching verification.
  const seen = new Set();
  const records = (transactions ?? []).filter((tx) => (tx.nonce ?? 0) === 0 && !seen.has(tx.consensus_timestamp) && seen.add(tx.consensus_timestamp));
  const rows = records.flatMap((tx) => classify(tx, { account, priceTinybar, isRedeemed, team, sellers }));
  const sum = (xs) => xs.reduce((s, r) => s + r.amount, 0);
  const revenue = rows.filter((r) => r.kind === "revenue");
  const outside = revenue.filter((r) => r.outside);
  const costs = rows.filter((r) => r.kind === "cost");
  const byCategory = Object.fromEntries(["input", "ledger", "other"].map((c) => [c, sum(costs.filter((r) => r.category === c))]));
  const oldest = rows.length ? Math.min(...rows.map((r) => seconds(r.consensusTimestamp))) : nowS;
  const windowDays = Math.max(1, (nowS - oldest) / DAY_S);
  const costTinybar = sum(costs);
  const dailyCost = costTinybar / windowDays;
  const outsideRevenueTinybar = sum(outside);
  return {
    account, network: NETWORK, priceTinybar, memoPrefix: MEMO_PREFIX,
    window: { since: oldest, days: Number(windowDays.toFixed(2)), complete },
    revenue: {
      outsideTinybar: outsideRevenueTinybar, outsideCalls: outside.length,
      outsidePayers: new Set(outside.map((r) => r.payer)).size,
      teamTinybar: sum(revenue) - outsideRevenueTinybar, teamCalls: revenue.length - outside.length,
    },
    costs: { totalTinybar: costTinybar, ...Object.fromEntries(Object.entries(byCategory).map(([k, v]) => [`${k}Tinybar`, v])), count: costs.length },
    netTinybar: outsideRevenueTinybar - costTinybar,
    balanceTinybar,
    runwayDays: balanceTinybar == null || dailyCost <= 0 ? null : Number((balanceTinybar / dailyCost).toFixed(1)),
    rows,
  };
}

export function createBooks({ config, store, fetch: fetchImpl = fetch, now = Date.now }) {
  const account = config.payee;
  const getJson = async (path) => {
    const res = await fetchImpl(`${config.mirrorUrl}${path}`);
    if (!res.ok) throw new Error(`mirror node error ${res.status}`);
    return res.json();
  };
  return coalesced(async () => {
    // The mirror node pages by time window and offers a `next` link even on short or empty pages, so the
    // walk stops at the account's creation time (complete history) or after MAX_PAGES (stated as truncated).
    const acct = await getJson(`/api/v1/accounts/${account}?transactions=false`);
    const createdAt = Number(acct.created_timestamp ?? 0);
    const transactions = [];
    let next = `/api/v1/transactions?account.id=${account}&order=desc&limit=100`;
    for (let pages = 0; next && pages < MAX_PAGES; pages++) {
      const body = await getJson(next);
      transactions.push(...(body.transactions ?? []));
      next = body.links?.next ?? null;
      const before = Number(/timestamp=lt:([\d.]+)/.exec(next ?? "")?.[1]);
      if (!(before > createdAt)) next = null; // reached the account's creation (or an unparseable link)
    }
    return summariseBooks(transactions, {
      account, priceTinybar: config.priceTinybar, isRedeemed: store.isRedeemed, teamAccounts: config.teamAccounts,
      inputSellers: config.inputSellers, balanceTinybar: acct.balance?.balance ?? null,
      nowS: Math.floor(now() / 1000), complete: !next,
    });
  }, { ttlMs: CACHE_MS, now });
}
