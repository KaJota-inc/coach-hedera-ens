// Coach x402 on Hedera — a pay-per-call agent endpoint settled on Hedera testnet.
// Dependency-free: Node's built-in http + fetch. Payment proof is a Hedera
// transaction id, verified against the public Hedera mirror node.
import http from "node:http";

const PORT = Number(process.env.PORT || 4021);
const PAYEE = process.env.HEDERA_PAYEE_ACCOUNT || "0.0.0"; // set to your testnet account id
const PRICE_TINYBARS = Number(process.env.PRICE_TINYBARS || 10_000_000); // 0.1 HBAR
const MIRROR = process.env.HEDERA_MIRROR || "https://testnet.mirrornode.hedera.com";
const NETWORK = "hedera-testnet";

const usedTxIds = new Set(); // replay guard: one payment buys one call

export function paymentRequirements(resource) {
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
      proof: "Send the HBAR, then retry with header X-PAYMENT: <hedera transaction id, e.g. 0.0.1234-1733500000-123456789>",
    }],
  };
}

// Mirror node wants 0.0.1234-1733500000-123456789; wallets often show 0.0.1234@1733500000.123456789
export function normaliseTxId(id) {
  const m = /^(\d+\.\d+\.\d+)[@-](\d+)[.-](\d+)$/.exec(String(id || "").trim());
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

export async function verifyPayment(rawTxId, fetchImpl = fetch) {
  const txId = normaliseTxId(rawTxId);
  if (!txId) return { ok: false, reason: "X-PAYMENT is not a Hedera transaction id" };
  if (usedTxIds.has(txId)) return { ok: false, reason: "payment already used" };
  const res = await fetchImpl(`${MIRROR}/api/v1/transactions/${txId}`);
  if (res.status === 404) return { ok: false, reason: "transaction not found on mirror node (yet)" };
  if (!res.ok) return { ok: false, reason: `mirror node error ${res.status}` };
  const body = await res.json();
  const tx = (body.transactions || [])[0];
  if (!tx) return { ok: false, reason: "no transaction in mirror node response" };
  if (tx.result !== "SUCCESS") return { ok: false, reason: `transaction result ${tx.result}` };
  const paid = (tx.transfers || [])
    .filter((t) => t.account === PAYEE && t.amount > 0)
    .reduce((s, t) => s + t.amount, 0);
  if (paid < PRICE_TINYBARS) return { ok: false, reason: `paid ${paid} tinybar to ${PAYEE}, need ${PRICE_TINYBARS}` };
  usedTxIds.add(txId);
  return { ok: true, txId, paid, consensusTimestamp: tx.consensus_timestamp };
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
    const proof = req.headers["x-payment"];
    if (!proof) return send(res, 402, paymentRequirements(url.pathname));
    try {
      const v = await verifyPayment(proof);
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
