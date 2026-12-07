// Coach x402 on Hedera — a pay-per-call agent endpoint settled on Hedera testnet.
// Payment proof is a Hedera transaction id, verified against the public Hedera mirror node.
// The server holds no Hedera keys; it uses the SDK only to verify the payer's signature.
import http from "node:http";
import { isIP } from "node:net";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { PublicKey } from "@hashgraph/sdk";

// Fail closed on config: a non-numeric PRICE_TINYBARS used to become NaN, and `paid < NaN` is false (any amount passed).
function posInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const v = Number(raw);
  if (!Number.isSafeInteger(v) || v <= 0) throw new Error(`${name} must be a positive integer, got "${raw}"`);
  return v;
}
const PORT = posInt("PORT", 4021);
const PAYEE = process.env.HEDERA_PAYEE_ACCOUNT || "0.0.0"; // set to your testnet account id
const PRICE_TINYBARS = posInt("PRICE_TINYBARS", 10_000_000); // 0.1 HBAR
const MIRROR = process.env.HEDERA_MIRROR || "https://testnet.mirrornode.hedera.com";
const NETWORK = "hedera-testnet";
const NONCE_TTL_S = posInt("NONCE_TTL_S", 600); // a 402 quote is valid for 10 min
const MAX_PAYMENT_AGE_S = posInt("MAX_PAYMENT_AGE_S", 600); // payment must be this recent
const MEMO_PREFIX = "coach-x402:";
const USED_TXIDS_FILE = process.env.USED_TXIDS_FILE || "./data/used-txids.json";
if (process.env.NONCE_SECRET === "change-me") throw new Error("NONCE_SECRET is the .env.example placeholder; set a long random secret (nonces would be forgeable).");
const NONCE_SECRET = process.env.NONCE_SECRET || randomBytes(32).toString("hex");
if (!process.env.NONCE_SECRET) console.warn("NONCE_SECRET not set: using a random one; quotes issued before a restart will be rejected.");

const nowSec = () => Math.floor(Date.now() / 1000);

// ---- replay guard: persisted set of redeemed tx ids + in-flight reservations ----
function loadUsed() {
  try { return existsSync(USED_TXIDS_FILE) ? JSON.parse(readFileSync(USED_TXIDS_FILE, "utf8")) : []; }
  catch (e) { console.error(`Could not read ${USED_TXIDS_FILE} (${e.message}); starting with an empty replay list (freshness window still applies).`); return []; }
}
const usedTxIds = new Set(loadUsed().map((id) => normaliseTxId(id) || id)); // canonicalise older entries
const inFlight = new Set();
// Best effort: a failed write must not fail a call the payer has already paid for.
// The in-memory set still guards this process; the freshness window bounds the gap after a restart.
function persistUsed() {
  try {
    mkdirSync(dirname(USED_TXIDS_FILE), { recursive: true });
    const tmp = `${USED_TXIDS_FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify([...usedTxIds]));
    renameSync(tmp, USED_TXIDS_FILE); // atomic replace
  } catch (e) {
    console.error(`Could not persist redeemed tx ids to ${USED_TXIDS_FILE}: ${e.message}`);
  }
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
      proof: "Send the HBAR with the given memo, then retry with headers X-PAYMENT: <hedera transaction id> and X-PAYMENT-SIGNATURE: <hex signature by the paying account's key over the canonical id: shard.realm.num-seconds-nanos, no leading zeros, nanos as 9 digits, e.g. 0.0.1234-1733500000-012345678>",
    }],
  };
}

// Canonical mirror form: 0.0.1234-1733500000-012345678 (no leading zeros in shard/realm/num/seconds,
// nanos zero-padded to exactly 9 digits, as the mirror node and the SDK print it). Wallets often show
// 0.0.1234@1733500000.012345678. Canonicalising matters: the mirror resolves leading-zero variants to the
// same transaction, so keying the replay guard on the raw string would let one payment buy many calls.
export function normaliseTxId(id) {
  const m = /^(\d{1,20})\.(\d{1,20})\.(\d{1,20})[@-](\d{1,20})[.-](\d{1,9})$/.exec(String(id || "").trim());
  if (!m) return null;
  const n = (s) => BigInt(s).toString();
  return `${n(m[1])}.${n(m[2])}.${n(m[3])}-${n(m[4])}-${m[5].padStart(9, "0")}`;
}

async function payerSignatureValid(payerAccount, txId, signatureHex, fetchImpl) {
  const res = await fetchImpl(`${MIRROR}/api/v1/accounts/${payerAccount}?transactions=false`);
  if (!res.ok) return `could not fetch payer key (${res.status})`;
  const { key } = await res.json();
  let pub;
  try {
    if (key?._type === "ECDSA_SECP256K1") pub = PublicKey.fromStringECDSA(key.key);
    else if (key?._type === "ED25519") pub = PublicKey.fromStringED25519(key.key);
    else return `unsupported payer key type ${key?._type}`;
  } catch { return "payer key from mirror node could not be parsed"; }
  try {
    return pub.verify(Buffer.from(txId), Buffer.from(signatureHex, "hex")) ? null : "payer signature does not match";
  } catch { return "payer signature is malformed"; }
}

// proof = { txId, signature }. `now` (seconds) is injectable for tests.
// "Payer" is the account in the transaction id (the fee payer, which must have signed the transaction).
export async function verifyPayment(proof, fetchImpl = fetch, now = nowSec()) {
  const txId = normaliseTxId(proof?.txId);
  if (!txId) return { ok: false, reason: "X-PAYMENT is not a Hedera transaction id" };
  if (!/^(?:[0-9a-f]{2}){64,72}$/i.test(proof?.signature || "")) return { ok: false, reason: "missing or malformed X-PAYMENT-SIGNATURE (payer signature over the tx id)" };
  if (usedTxIds.has(txId)) return { ok: false, reason: "payment already used" };
  // Authenticate BEFORE reserving: someone who can't sign as the payer must never hold the
  // reservation, or they could block the real payer while their attempt waits on the mirror node.
  const sigErr = await payerSignatureValid(txId.split("-")[0], txId, proof.signature, fetchImpl);
  if (sigErr) return { ok: false, reason: sigErr };
  if (usedTxIds.has(txId)) return { ok: false, reason: "payment already used" };
  if (inFlight.has(txId)) return { ok: false, retryable: true, reason: "redemption in progress, retry" };
  inFlight.add(txId); // reserve synchronously (no await since the checks above), so concurrent redemptions lose
  try {
    const res = await fetchImpl(`${MIRROR}/api/v1/transactions/${txId}`);
    if (res.status === 404) return { ok: false, retryable: true, reason: "transaction not found on mirror node (yet)" };
    if (!res.ok) return { ok: false, reason: `mirror node error ${res.status}` };
    const txs = (await res.json()).transactions || [];
    const tx = txs.find((t) => (t.nonce ?? 0) === 0 && !t.scheduled); // the parent record, not a child/scheduled one
    if (!tx) return { ok: false, reason: "no transaction in mirror node response" };
    // Fail closed: the record must be exactly the canonical id we reserved and the payer signed.
    if (tx.transaction_id !== txId) return { ok: false, reason: `mirror node returned transaction ${tx.transaction_id}, not ${txId}` };
    if (tx.result !== "SUCCESS") return { ok: false, reason: `transaction result ${tx.result}` };

    const memo = Buffer.from(tx.memo_base64 || "", "base64").toString("utf8");
    if (!memo.startsWith(MEMO_PREFIX)) return { ok: false, reason: `memo does not carry a Coach nonce (expected "${MEMO_PREFIX}<nonce>")` };
    const nonceErr = checkNonce(memo.slice(MEMO_PREFIX.length), now);
    if (nonceErr) return { ok: false, reason: nonceErr };

    const age = now - Math.floor(Number(tx.consensus_timestamp));
    if (!(age <= MAX_PAYMENT_AGE_S)) return { ok: false, reason: `payment too old (${age}s; max ${MAX_PAYMENT_AGE_S}s)` };

    const credited = (tx.transfers || []).filter((t) => t.account === PAYEE && t.amount > 0).reduce((s, t) => s + t.amount, 0);
    const stakingReward = (tx.staking_reward_transfers || []).filter((t) => t.account === PAYEE).reduce((s, t) => s + t.amount, 0);
    const paid = credited - stakingReward; // a staking payout from 0.0.800 is not a payment
    if (paid < PRICE_TINYBARS) return { ok: false, reason: `paid ${paid} tinybar to ${PAYEE}, need ${PRICE_TINYBARS}` };

    usedTxIds.add(txId);
    persistUsed();
    return { ok: true, txId, paid, consensusTimestamp: tx.consensus_timestamp };
  } finally {
    inFlight.delete(txId);
  }
}

// ---- the paid product: a short coaching answer from Gemini, with a template fallback ----
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const GEMINI_TIMEOUT_MS = posInt("GEMINI_TIMEOUT_MS", 8000);
const COACH_PROMPT = "You are Coach, a concise business coach for small merchants and informal traders in emerging markets. " +
  "Answer in at most 90 words: one clear recommendation, two concrete next steps, and one number to track this week. Plain text, no markdown headings.";

function templateAnswer(q) {
  return `Coach: for "${q}" — pick one metric for this week, run one small experiment against it, and review the number on Friday.`;
}

export async function coachAnswer(question, fetchImpl = fetch) {
  const q = (question || "").trim().slice(0, 500) || "How do I grow my small shop?";
  const key = process.env.GEMINI_API_KEY;
  if (!key) return { answer: templateAnswer(q), source: "template" };
  try {
    const res = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: COACH_PROMPT }] },
        contents: [{ role: "user", parts: [{ text: q }] }],
        generationConfig: { maxOutputTokens: 300, temperature: 0.6, thinkingConfig: { thinkingBudget: 0 } },
      }),
      signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`gemini ${res.status}`);
    const text = (await res.json()).candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("").trim();
    if (!text) throw new Error("gemini returned no text");
    return { answer: text, source: GEMINI_MODEL };
  } catch (e) {
    console.warn(`Gemini failed (${e.message}); using template answer`);
    return { answer: templateAnswer(q), source: "template" };
  }
}

// ---- public feed: what this server actually served, cross-checked against the mirror node ----
// Headline numbers count only payments this server REDEEMED (tx id in the replay list) at full price,
// from accounts other than our own test accounts. Mirror data alone can't prove a call was served,
// and anyone can send tiny transfers with a look-alike memo.
const TEAM_ACCOUNTS = new Set((process.env.TEAM_ACCOUNTS ?? "0.0.11768477").split(",").map((s) => s.trim()).filter(Boolean));
let feedCache = { at: 0, body: null };
export function summariseFeed(transactions, redeemed = usedTxIds) {
  const rows = [];
  for (const tx of transactions || []) {
    if (tx.result !== "SUCCESS") continue;
    const memo = Buffer.from(tx.memo_base64 || "", "base64").toString("utf8");
    if (!memo.startsWith("coach-x402")) continue;
    const amount = (tx.transfers || []).filter((t) => t.account === PAYEE && t.amount > 0).reduce((s, t) => s + t.amount, 0);
    if (amount < PRICE_TINYBARS) continue; // below the price is never a paid call (and is the cheap way to spam)
    const payer = tx.transaction_id.split("-")[0];
    rows.push({ txId: tx.transaction_id, payer, amount, consensusTimestamp: tx.consensus_timestamp,
      served: redeemed.has(tx.transaction_id), team: TEAM_ACCOUNTS.has(payer),
      hashscan: `https://hashscan.io/testnet/transaction/${tx.consensus_timestamp}` });
  }
  const served = rows.filter((r) => r.served);
  const external = served.filter((r) => !r.team);
  return {
    payee: PAYEE, network: NETWORK, priceTinybar: PRICE_TINYBARS, window: "last 100 transfers into the payee",
    servedCalls: served.length, teamTestCalls: served.length - external.length,
    externalCalls: external.length, externalEarnedTinybar: external.reduce((s, r) => s + r.amount, 0),
    payments: rows,
  };
}
async function feed(fetchImpl = fetch) {
  if (feedCache.body && Date.now() - feedCache.at < 10_000) return feedCache.body;
  const res = await fetchImpl(`${MIRROR}/api/v1/transactions?account.id=${PAYEE}&transactiontype=CRYPTOTRANSFER&result=success&order=desc&limit=100`);
  if (!res.ok) throw new Error(`mirror node error ${res.status}`);
  feedCache = { at: Date.now(), body: summariseFeed((await res.json()).transactions) };
  return feedCache.body;
}

const LANDING = readFileSync(new URL("./public/index.html", import.meta.url), "utf8");

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body, null, 2));
}

// ---- per-IP limit on payment proofs: each one costs mirror-node lookups ----
const PROOFS_PER_MIN = posInt("PROOFS_PER_MIN", 30); // the agent needs at most ~15/min while waiting on the mirror
const proofHits = new Map(); // ip -> { window, n }
export function allowProof(ip, now = nowSec()) {
  const window = Math.floor(now / 60);
  if (proofHits.size > 10_000) for (const [k, v] of proofHits) if (v.window !== window) proofHits.delete(k);
  const e = proofHits.get(ip);
  if (!e || e.window !== window) { proofHits.set(ip, { window, n: 1 }); return true; }
  return ++e.n <= PROOFS_PER_MIN;
}
// Client IP for rate limiting: the RIGHTMOST public address in X-Forwarded-For. Proxies append, so
// entries a client injects sit to the left of the one Render records; private hops to the right of it
// are our own proxies (Render's internal hop, the hub's Caddy). Taking the last hop blindly would make
// every client behind the hub share one bucket.
const PRIVATE_IP = /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|169\.254\.|::1$|f[cd][0-9a-f]{2}:|fe80:|::ffff:(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.))/i;
export function clientIp(xff, remote) {
  const hops = String(xff || "").split(",").map((s) => s.trim()).filter(Boolean);
  for (let i = hops.length - 1; i >= 0; i--) if (isIP(hops[i]) && !PRIVATE_IP.test(hops[i])) return hops[i]; // junk tokens are skipped
  return remote;
}

export const server = http.createServer((req, res) => {
  // An async handler's rejection is unhandled and kills the process (one bad request = outage), so catch everything.
  handle(req, res).catch((e) => {
    console.error(`request failed: ${e.message}`);
    if (!res.headersSent) send(res, 400, { error: "bad request" }); else res.destroy();
  });
});

async function handle(req, res) {
  // Fixed base: the Host header is client-controlled and an invalid one made `new URL` throw.
  const url = new URL(req.url, "http://localhost");
  const prefix = /^\/[\w-]{1,40}$/.test(req.headers["x-forwarded-prefix"] || "") ? req.headers["x-forwarded-prefix"] : "";
  if (url.pathname === "/") {
    if ((req.headers.accept || "").includes("text/html")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(LANDING);
    }
    return send(res, 200, { name: "Coach x402 on Hedera", paid: "/api/coach?q=...", feed: "/api/feed", price: `${PRICE_TINYBARS} tinybar`, payTo: PAYEE, network: NETWORK });
  }
  if (url.pathname === "/api/feed") {
    try { return send(res, 200, await feed(), { "cache-control": "public, max-age=10" }); }
    catch (e) { return send(res, 502, { error: e.message }); }
  }
  if (url.pathname === "/healthz") return send(res, 200, { ok: true });
  if (url.pathname === "/api/coach") {
    const txId = req.headers["x-payment"];
    if (!txId) return send(res, 402, paymentRequirements(prefix + url.pathname));
    if (!allowProof(clientIp(req.headers["x-forwarded-for"], req.socket.remoteAddress))) return send(res, 429, { error: `too many payment proofs; limit ${PROOFS_PER_MIN}/min per IP` }, { "retry-after": "60" });
    try {
      const v = await verifyPayment({ txId, signature: req.headers["x-payment-signature"] });
      if (!v.ok) return send(res, 402, { error: v.reason, ...paymentRequirements(prefix + url.pathname) });
      return send(res, 200, await coachAnswer(url.searchParams.get("q")),
        { "x-payment-response": JSON.stringify({ settled: true, network: NETWORK, txId: v.txId, paid: v.paid }) });
    } catch (e) {
      return send(res, 502, { error: `verification failed: ${e.message}` });
    }
  }
  send(res, 404, { error: "not found" });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  server.listen(PORT, () => console.log(`Coach x402 on Hedera listening on http://localhost:${PORT} (payTo ${PAYEE})`));
}
