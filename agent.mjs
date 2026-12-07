// A paying agent: asks Coach a question, receives HTTP 402, pays in HBAR on Hedera testnet,
// then retries with the transaction id as proof and prints the answer.
// Run: node --env-file=.env agent.mjs "how should I price my product?"
import { Client, TransferTransaction, Hbar, HbarUnit, PrivateKey } from "@hashgraph/sdk";

const { HEDERA_OPERATOR_ID, HEDERA_OPERATOR_KEY } = process.env;
const COACH_URL = process.env.COACH_URL || "http://localhost:4021";
const MAX_PRICE_TINYBARS = Number(process.env.MAX_PRICE_TINYBARS || 100_000_000); // agent's spend cap: 1 HBAR
const question = process.argv.slice(2).join(" ") || "How should I price my product?";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (step, msg) => console.log(`[${step}] ${msg}`);

if (!HEDERA_OPERATOR_ID || !HEDERA_OPERATOR_KEY) {
  console.error("Missing HEDERA_OPERATOR_ID / HEDERA_OPERATOR_KEY in .env (see .env.example).");
  process.exit(1);
}

const url = `${COACH_URL}/api/coach?q=${encodeURIComponent(question)}`;

// 1. Ask without paying.
log("1/4", `GET ${url}`);
const first = await fetch(url);
if (first.status !== 402) {
  console.log(`Expected 402, got ${first.status}:`, await first.text());
  process.exit(1);
}
const terms = (await first.json()).accepts?.[0];
if (!terms || terms.network !== "hedera-testnet" || terms.asset !== "HBAR") {
  console.error("Unsupported payment terms:", terms);
  process.exit(1);
}
const price = Number(terms.maxAmountRequired);
log("2/4", `402 Payment Required: ${price} tinybar to ${terms.payTo} on ${terms.network}`);
if (price > MAX_PRICE_TINYBARS) {
  console.error(`Price ${price} exceeds the agent's cap of ${MAX_PRICE_TINYBARS} tinybar; not paying.`);
  process.exit(1);
}

// 2. Pay on Hedera testnet.
const client = Client.forTestnet().setOperator(HEDERA_OPERATOR_ID, HEDERA_OPERATOR_KEY);
const amount = Hbar.from(price, HbarUnit.Tinybar);
let resp, receipt;
try {
  resp = await new TransferTransaction()
    .addHbarTransfer(HEDERA_OPERATOR_ID, amount.negated())
    .addHbarTransfer(terms.payTo, amount)
    .setTransactionMemo(terms.extra?.memo || "coach-x402 payment") // binds the payment to this 402 quote
    .execute(client);
  receipt = await resp.getReceipt(client);
} catch (e) {
  console.error(`Payment failed on Hedera: ${e.status ?? e.message}. Check HEDERA_OPERATOR_ID/KEY and the account balance.`);
  client.close();
  process.exit(1);
}
const txId = resp.transactionId.toString();
client.close();
// Prove we are the payer: sign the tx id (mirror-node form) with the paying account's key.
// The tx id is public on-chain; this signature travels only to the server, so a watcher can't redeem it first.
const mirrorTxId = txId.replace("@", "-").replace(/\.(\d+)$/, "-$1");
const signature = Buffer.from(PrivateKey.fromStringDer(HEDERA_OPERATOR_KEY).sign(Buffer.from(mirrorTxId))).toString("hex");
log("3/4", `Paid: ${receipt.status} — tx ${txId}`);
log("   ", `HashScan: https://hashscan.io/testnet/transaction/${encodeURIComponent(txId)}`);

// 3. Retry with proof. The mirror node can lag a few seconds behind consensus.
for (let attempt = 1; attempt <= 15; attempt++) {
  const res = await fetch(url, { headers: { "X-PAYMENT": txId, "X-PAYMENT-SIGNATURE": signature } });
  const body = await res.json();
  if (res.status === 429) { // rate-limited: wait it out rather than abandon a paid call (the quote stays valid ~10 min)
    const wait = Math.min(60, Number(res.headers.get("retry-after")) || 10);
    log("...", `rate-limited (attempt ${attempt}); waiting ${wait}s`);
    await sleep(wait * 1000);
    continue;
  }
  if (res.status === 200) {
    log("4/4", `200 OK (answered by ${body.source}) — ${body.answer}`);
    console.log("X-PAYMENT-RESPONSE:", res.headers.get("x-payment-response"));
    process.exit(0);
  }
  if (!/not found|in progress/.test(body.error || "")) {
    console.error(`Payment rejected: ${body.error}`);
    process.exit(1);
  }
  log("...", `${body.error} (attempt ${attempt}); retrying in 2s`);
  await sleep(2000);
}
console.error("Gave up waiting for the mirror node.");
process.exit(1);
