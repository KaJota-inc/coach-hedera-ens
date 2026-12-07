// x402-style payment terms and verification against the public Hedera mirror node.
// The server holds no Hedera keys: the mirror node is the source of truth, and the SDK is used
// only to check the payer's signature.
//
// A payment proof is { txId, signature } (agents) or { txId, claim } (wallets that cannot sign a message).
// It buys exactly one call if, and only if:
//   1. txId is a Hedera transaction id (canonicalised, see txid.mjs);
//   2. the redeemer is authenticated, either way being a secret that never goes on-chain, so a watcher
//      cannot redeem someone else's payment first:
//      - signature: the payer's signature over that canonical id, checked against the payer account's
//        current key on the mirror node; or
//      - claim: the claimToken from the 402 terms, an HMAC of the quote nonce that only the requester
//        received. It must match the nonce in this payment's memo;
//   3. the id has not been redeemed and is not being redeemed right now;
//   4. the mirror record is that exact transaction, and its result is SUCCESS;
//   5. its consensus time is within MAX_PAYMENT_AGE_S of now (bounds replay if the replay file is lost);
//   6. its memo is "coach-x402:<nonce>" with a nonce this server issued, and it reached consensus
//      while that quote was valid (judged at consensus time, so mirror lag never expires a paid quote);
//   7. it moved at least the price, net, into the payee account (staking rewards excluded).
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { PublicKey } from "@hashgraph/sdk";
import { ERC8004_REGISTRY, MEMO_PREFIX, NETWORK } from "./config.mjs";
import { normaliseTxId, payerOf } from "./txid.mjs";

export const nowSec = () => Math.floor(Date.now() / 1000);
const SIGNATURE_HEX = /^[0-9a-f]{128}$/i; // 64 bytes: ECDSA secp256k1 r||s, or Ed25519
const NONCE = /^(\d{1,12})\.([1-9]\d{0,14})\.([0-9a-f]{16})\.([0-9a-f]{16})$/;
const CLAIM_HEX = /^[0-9a-f]{32}$/i;
const CLOCK_SKEW_S = 60;

const reject = (code, reason, retryable = false) => ({ ok: false, code, reason, retryable });

// Stateless quote nonce "<issuedAt>.<priceTinybar>.<salt16>.<hmac16>": anyone can read it, only this server can
// mint it. The price is bound in because it adapts to Coach's input costs: a quote is honoured at the price it was
// issued at, never at whatever the price is when the payment arrives. The random salt makes every quote unique.
// Without it, everyone quoted in the same second would share a nonce, and so a claim token: someone fetching a
// quote every second could redeem any wallet payment.
export function createNonces({ secret, payee, ttlS, random = () => randomBytes(8).toString("hex") }) {
  const mac = (issuedAt, price, salt) => createHmac("sha256", secret).update(`${payee}:${issuedAt}:${price}:${salt}`).digest("hex").slice(0, 16);
  // Domain-separated from the nonce MAC, and never written on-chain: knowing a memo does not give its claim token.
  const claimFor = (nonce) => createHmac("sha256", secret).update(`claim:${payee}:${nonce}`).digest("hex").slice(0, 32);
  return {
    issue: (now, price) => {
      if (!Number.isSafeInteger(price) || price < 1) throw new Error(`cannot quote price ${price}`);
      const salt = random();
      return `${now}.${price}.${salt}.${mac(now, price, salt)}`;
    },
    claimFor,
    claimMatches: (nonce, claim) => CLAIM_HEX.test(claim) && timingSafeEqual(Buffer.from(claimFor(nonce)), Buffer.from(claim.toLowerCase())),
    // { price } if a payment that reached consensus at `paidAt` (seconds) falls inside the quote's window,
    // else { error }. NaN fails closed.
    check(nonce, paidAt) {
      const m = NONCE.exec(nonce);
      if (!m) return { error: "invalid nonce in memo" };
      const [, issued, price, salt, tag] = m;
      if (!timingSafeEqual(Buffer.from(mac(issued, price, salt)), Buffer.from(tag))) return { error: "invalid nonce in memo (not issued by this server)" };
      const issuedAt = Number(issued);
      if (!(paidAt <= issuedAt + ttlS)) return { error: `paid ${paidAt - issuedAt - ttlS}s after the quote expired; request a new quote` };
      if (!(paidAt >= issuedAt - CLOCK_SKEW_S)) return { error: "paid before the quote was issued" };
      return { price: Number(price) };
    },
  };
}

export function createPayments({ config, store, fetch: fetchImpl = fetch, now = nowSec }) {
  const { payee, priceTinybar, mirrorUrl, nonceTtlS, maxPaymentAgeS } = config;
  const nonces = createNonces({ secret: config.nonceSecret, payee, ttlS: nonceTtlS });

  // `quote` is the adaptive price (see pricing.mjs); it never goes below the configured floor price.
  function requirements(resource, { quote = priceTinybar } = {}) {
    const t = now();
    const price = Math.max(priceTinybar, quote);
    const nonce = nonces.issue(t, price);
    return {
      x402Version: 1,
      accepts: [{
        scheme: "hedera-transfer",
        network: NETWORK,
        asset: "HBAR",
        maxAmountRequired: String(price),
        unit: "tinybar",
        payTo: payee,
        resource,
        description: "One coaching answer from the Coach agent",
        maxTimeoutSeconds: nonceTtlS,
        extra: {
          nonce, memo: `${MEMO_PREFIX}${nonce}`, expiresAt: t + nonceTtlS, claimToken: nonces.claimFor(nonce),
          ...(config.agentId ? { erc8004: { registry: ERC8004_REGISTRY, agentId: String(config.agentId) } } : {}),
        },
        proof: "Send the HBAR with the given memo, then retry with header X-PAYMENT: <hedera transaction id> and either " +
          "X-PAYMENT-CLAIM: <extra.claimToken; keep it private> or X-PAYMENT-SIGNATURE: <hex signature by the paying " +
          "account's key over the canonical id: shard.realm.num-seconds-nanos, no leading zeros, nanos as 9 digits, " +
          "e.g. 0.0.1234-1733500000-012345678>",
      }],
    };
  }

  async function verify(proof) {
    const t = now();
    const txId = normaliseTxId(proof?.txId);
    if (!txId) return reject("malformed_tx_id", "X-PAYMENT is not a Hedera transaction id");
    if (!proof?.signature && proof?.claim) return verifyByClaim(txId, String(proof.claim), t);
    const signature = String(proof?.signature ?? "");
    if (!SIGNATURE_HEX.test(signature)) return reject("malformed_signature", "missing or malformed X-PAYMENT-SIGNATURE (payer signature over the tx id)");
    if (store.isRedeemed(txId)) return reject("already_used", "payment already used");

    // Authenticate BEFORE reserving: someone who cannot sign as the payer must never hold the
    // reservation, or they could block the real payer while their attempt waits on the mirror node.
    const sigErr = await checkPayerSignature(txId, signature);
    if (sigErr) return sigErr;

    if (!store.reserve(txId)) {
      return store.isRedeemed(txId)
        ? reject("already_used", "payment already used")
        : reject("in_progress", "this payment is being redeemed by another request; retry", true);
    }
    try {
      const fetched = await fetchRecord(txId);
      if (!fetched.ok) return fetched;
      return settle(txId, evaluate(fetched.tx, txId, t));
    } finally {
      store.release(txId);
    }
  }

  // Claim path: the claim is bound to the memo's nonce, so the record must be fetched to authenticate.
  // Authentication still comes BEFORE the reservation, so a bogus claim can never block the real payer.
  async function verifyByClaim(txId, claim, t) {
    if (!CLAIM_HEX.test(claim)) return reject("malformed_claim", "malformed X-PAYMENT-CLAIM (the 32-hex claimToken from the 402 terms)");
    if (store.isRedeemed(txId)) return reject("already_used", "payment already used");
    const fetched = await fetchRecord(txId);
    if (!fetched.ok) return fetched;
    const nonce = memoNonce(fetched.tx);
    if (nonce === null || !nonces.claimMatches(nonce, claim)) return reject("bad_claim", "claim token does not match this payment's quote");
    if (!store.reserve(txId)) {
      return store.isRedeemed(txId)
        ? reject("already_used", "payment already used")
        : reject("in_progress", "this payment is being redeemed by another request; retry", true);
    }
    try {
      return settle(txId, evaluate(fetched.tx, txId, t)); // the record is immutable, so no second fetch is needed
    } finally {
      store.release(txId);
    }
  }

  const settle = (txId, result) => {
    if (result.ok) store.redeem(txId);
    return result;
  };

  async function checkPayerSignature(txId, signature) {
    const res = await fetchImpl(`${mirrorUrl}/api/v1/accounts/${payerOf(txId)}?transactions=false`);
    if (!res.ok) return reject("mirror_error", `could not fetch the payer's key (mirror node ${res.status})`, res.status >= 500 || res.status === 429);
    const { key } = await res.json();
    let publicKey;
    try {
      if (key?._type === "ECDSA_SECP256K1") publicKey = PublicKey.fromStringECDSA(key.key);
      else if (key?._type === "ED25519") publicKey = PublicKey.fromStringED25519(key.key);
      else return reject("bad_signature", `unsupported payer key type ${key?._type}`); // key lists and threshold keys fail closed
    } catch {
      return reject("bad_signature", "payer key from mirror node could not be parsed");
    }
    try {
      return publicKey.verify(Buffer.from(txId), Buffer.from(signature, "hex")) ? null : reject("bad_signature", "payer signature does not match");
    } catch {
      return reject("bad_signature", "payer signature is malformed");
    }
  }

  // The parent record for txId, or a rejection.
  async function fetchRecord(txId) {
    const res = await fetchImpl(`${mirrorUrl}/api/v1/transactions/${txId}`);
    if (res.status === 404) return reject("not_found", "transaction not found on the mirror node yet; retry in a few seconds", true);
    if (!res.ok) return reject("mirror_error", `mirror node error ${res.status}`, res.status >= 500 || res.status === 429);

    // The parent record (not a child or scheduled execution). At most one record per id can succeed; a failed
    // duplicate (e.g. a node's due-diligence failure) must not shadow it, so prefer SUCCESS, else the earliest.
    const parents = ((await res.json()).transactions ?? [])
      .filter((r) => (r.nonce ?? 0) === 0 && !r.scheduled)
      .sort((a, b) => compareTimestamps(a.consensus_timestamp, b.consensus_timestamp));
    const tx = parents.find((r) => r.result === "SUCCESS") ?? parents[0];
    if (!tx) return reject("not_found", "no transaction in the mirror node response", true);
    return { ok: true, tx };
  }

  // Every check on the record itself; pure, so it can run after the reservation without awaiting.
  function evaluate(tx, txId, t) {
    // Fail closed: the record must be exactly the canonical id we reserved and the payer signed.
    if (tx.transaction_id !== txId) return reject("id_mismatch", `mirror node returned transaction ${tx.transaction_id}, not ${txId}`);
    if (tx.result !== "SUCCESS") return reject("tx_failed", `transaction result ${tx.result}`);

    const paidAt = Math.floor(Number(tx.consensus_timestamp));
    const age = t - paidAt;
    if (!(age <= maxPaymentAgeS)) return reject("too_old", `payment too old (${age}s; max ${maxPaymentAgeS}s)`); // NaN fails closed

    const nonce = memoNonce(tx);
    if (nonce === null) return reject("bad_memo", `memo does not carry a Coach quote nonce (expected "${MEMO_PREFIX}<nonce>")`);
    const quoted = nonces.check(nonce, paidAt);
    if (quoted.error) return reject("bad_nonce", quoted.error);

    const need = Math.max(priceTinybar, quoted.price); // the quoted price, and never below the floor
    const paid = netTinybarTo(payee, tx);
    if (!(paid >= need)) return reject("underpaid", `paid ${paid} tinybar to ${payee}, need ${need}`);

    const debited = [...new Set((tx.transfers ?? []).filter((x) => x.amount < 0).map((x) => x.account))]; // for team attribution
    return { ok: true, txId, paid, price: need, payer: payerOf(txId), debited, consensusTimestamp: tx.consensus_timestamp };
  }

  return { requirements, verify };
}

const memoNonce = (tx) => {
  const memo = Buffer.from(tx.memo_base64 ?? "", "base64").toString("utf8");
  return memo.startsWith(MEMO_PREFIX) ? memo.slice(MEMO_PREFIX.length) : null;
};

// Net HBAR into `account`, minus any staking reward paid to it in the same transaction
// (a reward from 0.0.800 rides along whenever a staked account is touched; it is not a payment).
export function netTinybarTo(account, tx) {
  const sum = (list) => (list ?? []).filter((x) => x.account === account).reduce((s, x) => s + Number(x.amount), 0);
  return sum(tx.transfers) - sum(tx.staking_reward_transfers);
}

// "seconds.nanos" → BigInt nanoseconds; a malformed value sorts first and then fails the age check.
const toNanos = (ts) => {
  const m = /^(\d+)(?:\.(\d{1,9}))?$/.exec(String(ts));
  return m ? BigInt(m[1]) * 1_000_000_000n + BigInt((m[2] ?? "0").padEnd(9, "0")) : 0n;
};
function compareTimestamps(a, b) {
  const d = toNanos(a) - toNanos(b);
  return d < 0n ? -1 : d > 0n ? 1 : 0;
}
