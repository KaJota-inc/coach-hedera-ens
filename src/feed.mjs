// Public earnings feed: payments into the payee, cross-checked against what this server redeemed.
// Headline numbers count only payments this server REDEEMED, at full price, from accounts other than
// our own test accounts: mirror data alone cannot prove a call was served, and anyone can send tiny
// transfers with a look-alike memo.
import { NETWORK } from "./config.mjs";
import { netTinybarTo } from "./payments.mjs";
import { hashscanTxUrl, payerOf } from "./txid.mjs";

const FEED_MEMO = "coach-x402"; // also matches the pre-nonce memo of the first recorded paid call
const CACHE_MS = 10_000;

export function summariseFeed(transactions, { payee, priceTinybar, isRedeemed, teamAccounts }) {
  const team = new Set(teamAccounts);
  const rows = [];
  for (const tx of transactions ?? []) {
    if (tx.result !== "SUCCESS") continue;
    if (!Buffer.from(tx.memo_base64 ?? "", "base64").toString("utf8").startsWith(FEED_MEMO)) continue;
    const amount = netTinybarTo(payee, tx);
    if (amount < priceTinybar) continue; // below the price is never a paid call (and is the cheap way to spam)
    const payer = payerOf(tx.transaction_id);
    rows.push({
      txId: tx.transaction_id, payer, amount, consensusTimestamp: tx.consensus_timestamp,
      served: isRedeemed(tx.transaction_id), team: team.has(payer), hashscan: hashscanTxUrl(tx.consensus_timestamp),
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

// At most one mirror request per CACHE_MS, however many clients ask: concurrent callers share the in-flight
// fetch and failures are cached too. The public page must not be a lever for getting this server's IP
// rate-limited by the mirror node, which would stall payment verification.
export function createFeed({ config, store, fetch: fetchImpl = fetch, now = Date.now }) {
  let cache = { at: -Infinity, result: null };
  let inFlight = null;
  async function load() {
    const res = await fetchImpl(`${config.mirrorUrl}/api/v1/transactions?account.id=${config.payee}` +
      "&transactiontype=CRYPTOTRANSFER&result=success&order=desc&limit=100");
    if (!res.ok) throw new Error(`mirror node error ${res.status}`);
    return summariseFeed((await res.json()).transactions, {
      payee: config.payee, priceTinybar: config.priceTinybar, isRedeemed: store.isRedeemed, teamAccounts: config.teamAccounts,
    });
  }
  return async function feed() {
    if (now() - cache.at >= CACHE_MS) {
      inFlight ??= load()
        .then((body) => ({ body }), (error) => ({ error }))
        .then((result) => { cache = { at: now(), result }; inFlight = null; return result; });
      await inFlight;
    }
    if (cache.result.error) throw cache.result.error;
    return cache.result.body;
  };
}
