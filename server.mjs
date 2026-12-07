// Coach x402 on Hedera — a pay-per-call agent endpoint settled on Hedera testnet.
// Payment proof is a Hedera transaction id, verified against the public Hedera mirror node.
// The server holds no Hedera keys; it uses the SDK only to verify the payer's signature.
import http from "node:http";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { PublicKey } from "@hashgraph/sdk";

const PORT = Number(process.env.PORT || 4021);
const PAYEE = process.env.HEDERA_PAYEE_ACCOUNT || "0.0.0"; // set to your testnet account id
const PRICE_TINYBARS = Number(process.env.PRICE_TINYBARS || 10_000_000); // 0.1 HBAR
const MIRROR = process.env.HEDERA_MIRROR || "https://testnet.mirrornode.hedera.com";
const NETWORK = "hedera-testnet";
const NONCE_TTL_S = Number(process.env.NONCE_TTL_S || 600); // a 402 quote is valid for 10 min
const MAX_PAYMENT_AGE_S = Number(process.env.MAX_PAYMENT_AGE_S || 600); // payment must be this recent
const MEMO_PREFIX = "coach-x402:";
const USED_TXIDS_FILE = process.env.USED_TXIDS_FILE || "./data/used-txids.json";
const NONCE_SECRET = process.env.NONCE_SECRET || randomBytes(32).toString("hex");
if (!process.env.NONCE_SECRET) console.warn("NONCE_SECRET not set: using a random one; quotes issued before a restart will be rejected.");

const nowSec = () => Math.floor(Date.now() / 1000);

// ---- replay guard: persisted set of redeemed tx ids + in-flight reservations ----
const usedTxIds = new Set(existsSync(USED_TXIDS_FILE) ? JSON.parse(readFileSync(USED_TXIDS_FILE, "utf8")) : []);
const inFlight = new Set();
function persistUsed() {
  mkdirSync(dirname(USED_TXIDS_FILE), { recursive: true });
  const tmp = `${USED_TXIDS_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify([...usedTxIds]));
  renameSync(tmp, USED_TXIDS_FILE); // atomic replace
}

// ---- stateless quote nonce: "<issuedAt>.<hmac16>" ----
const mac = (issuedAt) => createHmac("sha256", NONCE_SECRET).update(`${PAYEE}:${issuedAt}`).digest("hex").slice(0, 16);
export function issueNonce(now = nowSec()) { return `${now}.${mac(now)}`; }
function checkNonce(nonce, now) {
  const m = /^(\d+)\.([0-9a-f]{16})$/.exec(nonce || "");
  if (!m) return "invalid nonce in memo";
  const expected = Buffer.from(mac(Number(m[1]))), given = Buffer.from(m[2]);
  if (!timingSafeEqual(expected, given)) return "invalid nonce in memo (not issued by this server)";
  const age = now - Number(m[1]);
  if (age > NONCE_TTL_S) return `nonce expired ${age - NONCE_TTL_S}s ago; request a new quote`;
  if (age < -60) return "nonce issued in the future";
  return null;
}

export function paymentRequirements(resource, now = nowSec()) {
  const nonce = issueNonce(now);
  return {
    x402Version: 1,
    accepts: [{
      scheme: "hedera-transfer",
      network: NETWORK,
      asset: "HBAR",
      maxAmountRequired: String(PRICE_TINYBARS),
      unit: "tinybar",
      payTo: PAYEE,
      resource,
      description: "One coaching answer from the Coach agent",
      maxTimeoutSeconds: NONCE_TTL_S,
      extra: { nonce, memo: `${MEMO_PREFIX}${nonce}`, expiresAt: now + NONCE_TTL_S },
      proof: "Send the HBAR with the given memo, then retry with headers X-PAYMENT: <hedera transaction id> and X-PAYMENT-SIGNATURE: <hex signature over that id (0.0.x-sec-nanos form) by the paying account's key>",
    }],
  };
}

// Mirror node wants 0.0.1234-1733500000-123456789; wallets often show 0.0.1234@1733500000.123456789
export function normaliseTxId(id) {
  const m = /^(\d+\.\d+\.\d+)[@-](\d+)[.-](\d+)$/.exec(String(id || "").trim());
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

async function payerSignatureValid(payerAccount, txId, signatureHex, fetchImpl) {
  const res = await fetchImpl(`${MIRROR}/api/v1/accounts/${payerAccount}?transactions=false`);
  if (!res.ok) return `could not fetch payer key (${res.status})`;
  const { key } = await res.json();
  let pub;
  if (key?._type === "ECDSA_SECP256K1") pub = PublicKey.fromStringECDSA(key.key);
  else if (key?._type === "ED25519") pub = PublicKey.fromStringED25519(key.key);
  else return `unsupported payer key type ${key?._type}`;
  try {
    return pub.verify(Buffer.from(txId), Buffer.from(signatureHex, "hex")) ? null : "payer signature does not match";
  } catch { return "payer signature is malformed"; }
}

// proof = { txId, signature }. `now` (seconds) is injectable for tests.
export async function verifyPayment(proof, fetchImpl = fetch, now = nowSec()) {
  const txId = normaliseTxId(proof?.txId);
  if (!txId) return { ok: false, reason: "X-PAYMENT is not a Hedera transaction id" };
  if (!/^[0-9a-f]{128,144}$/i.test(proof?.signature || "")) return { ok: false, reason: "missing or malformed X-PAYMENT-SIGNATURE (payer signature over the tx id)" };
  if (usedTxIds.has(txId)) return { ok: false, reason: "payment already used" };
  if (inFlight.has(txId)) return { ok: false, reason: "payment already used (redemption in progress)" };
  inFlight.add(txId); // reserve synchronously, before any await, so concurrent replays lose
  try {
    const res = await fetchImpl(`${MIRROR}/api/v1/transactions/${txId}`);
    if (res.status === 404) return { ok: false, reason: "transaction not found on mirror node (yet)" };
    if (!res.ok) return { ok: false, reason: `mirror node error ${res.status}` };
    const tx = ((await res.json()).transactions || [])[0];
    if (!tx) return { ok: false, reason: "no transaction in mirror node response" };
    if (tx.result !== "SUCCESS") return { ok: false, reason: `transaction result ${tx.result}` };

    const memo = Buffer.from(tx.memo_base64 || "", "base64").toString("utf8");
    if (!memo.startsWith(MEMO_PREFIX)) return { ok: false, reason: `memo does not carry a Coach nonce (expected "${MEMO_PREFIX}<nonce>")` };
    const nonceErr = checkNonce(memo.slice(MEMO_PREFIX.length), now);
    if (nonceErr) return { ok: false, reason: nonceErr };

    const age = now - Math.floor(Number(tx.consensus_timestamp));
    if (!(age <= MAX_PAYMENT_AGE_S)) return { ok: false, reason: `payment too old (${age}s; max ${MAX_PAYMENT_AGE_S}s)` };

    const paid = (tx.transfers || [])
      .filter((t) => t.account === PAYEE && t.amount > 0)
      .reduce((s, t) => s + t.amount, 0);
    if (paid < PRICE_TINYBARS) return { ok: false, reason: `paid ${paid} tinybar to ${PAYEE}, need ${PRICE_TINYBARS}` };

    const sigErr = await payerSignatureValid(txId.split("-")[0], txId, proof.signature, fetchImpl);
    if (sigErr) return { ok: false, reason: sigErr };

    usedTxIds.add(txId);
    persistUsed();
    return { ok: true, txId, paid, consensusTimestamp: tx.consensus_timestamp };
  } finally {
    inFlight.delete(txId);
  }
}

function coachAnswer(question) {
  const q = (question || "").trim() || "How do I grow my small shop?";
  return `Coach: for "${q}" — pick one metric for this week, run one small experiment against it, and review the number on Friday.`;
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body, null, 2));
}

export const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname === "/") {
    return send(res, 200, { name: "Coach x402 on Hedera", paid: "/api/coach?q=...", price: `${PRICE_TINYBARS} tinybar`, payTo: PAYEE, network: NETWORK });
  }
  if (url.pathname === "/api/coach") {
    const txId = req.headers["x-payment"];
    if (!txId) return send(res, 402, paymentRequirements(url.pathname));
    try {
      const v = await verifyPayment({ txId, signature: req.headers["x-payment-signature"] });
      if (!v.ok) return send(res, 402, { error: v.reason, ...paymentRequirements(url.pathname) });
      return send(res, 200, { answer: coachAnswer(url.searchParams.get("q")) },
        { "x-payment-response": JSON.stringify({ settled: true, network: NETWORK, txId: v.txId, paid: v.paid }) });
    } catch (e) {
      return send(res, 502, { error: `verification failed: ${e.message}` });
    }
  }
  send(res, 404, { error: "not found" });
});

if (import.meta.url === `file://${process.argv[1]}`) {
  server.listen(PORT, () => console.log(`Coach x402 on Hedera listening on http://localhost:${PORT} (payTo ${PAYEE})`));
}
