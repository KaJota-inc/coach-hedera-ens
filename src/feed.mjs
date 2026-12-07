// Public earnings feed: payments into the payee, cross-checked against what this server redeemed.
// Headline numbers count only payments this server REDEEMED, at full price, from accounts other than
// our own test accounts: mirror data alone cannot prove a call was served, and anyone can send tiny
// transfers with a look-alike memo.
import { coalesced } from "./coalesce.mjs";
import { NETWORK } from "./config.mjs";
import { netTinybarTo } from "./payments.mjs";
import { hashscanTxUrl, payerOf } from "./txid.mjs";

const FEED_MEMO = "coach-x402"; // also matches the pre-nonce memo of the first recorded paid call
const CACHE_MS = 10_000;

export function summariseFeed(transactions, { payee, priceTinybar, isRedeemed, teamAccounts }) {
  const team = new Set(teamAccounts);
  const rows = [];
  const seen = new Set();
  for (const tx of transactions ?? []) {
    if (tx.result !== "SUCCESS" || (tx.nonce ?? 0) !== 0 || tx.scheduled || seen.has(tx.transaction_id)) continue; // parents, once
    seen.add(tx.transaction_id);
    if (!Buffer.from(tx.memo_base64 ?? "", "base64").toString("utf8").startsWith(FEED_MEMO)) continue;
    const amount = netTinybarTo(payee, tx);
    if (amount < priceTinybar) continue; // below the price is never a paid call (and is the cheap way to spam)
    const payer = payerOf(tx.transaction_id);
    rows.push({
      txId: tx.transaction_id, payer, amount, consensusTimestamp: tx.consensus_timestamp,
      served: isRedeemed(tx.transaction_id), team: team.has(payer) || (tx.transfers ?? []).some((t) => t.amount < 0 && team.has(t.account)), hashscan: hashscanTxUrl(tx.consensus_timestamp),
    });
  }
  const served = rows.filter((r) => r.served);
  const external = served.filter((r) => !r.team);
  return {
    payee, network: NETWORK, priceTinybar, window: "last 100 transfers into the payee",
    servedCalls: served.length,
    teamTestCalls: served.length - external.length,
    externalCalls: external.length,
    externalEarnedTinybar: external.reduce((s, r) => s + r.amount, 0),
    payments: rows,
  };
}

export function createFeed({ config, store, fetch: fetchImpl = fetch, now = Date.now }) {
  return coalesced(async () => {
    const res = await fetchImpl(`${config.mirrorUrl}/api/v1/transactions?account.id=${config.payee}` +
      "&transactiontype=CRYPTOTRANSFER&result=success&order=desc&limit=100");
    if (!res.ok) throw new Error(`mirror node error ${res.status}`);
    return summariseFeed((await res.json()).transactions, {
      payee: config.payee, priceTinybar: config.priceTinybar, isRedeemed: store.isRedeemed, teamAccounts: config.teamAccounts,
    });
  }, { ttlMs: CACHE_MS, now });
}
