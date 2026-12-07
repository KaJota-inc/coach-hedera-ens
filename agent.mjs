// A paying agent: asks Coach a question, receives HTTP 402, pays in HBAR on Hedera testnet,
// then retries with the transaction id plus its signature as proof, and prints the answer.
// Run: npm run agent -- "how should I price my product?"
import { Client, Hbar, HbarUnit, PrivateKey, TransferTransaction } from "@hashgraph/sdk";
import { retryDecision } from "./src/retry.mjs";
import { normaliseTxId } from "./src/txid.mjs";

const { HEDERA_OPERATOR_ID, HEDERA_OPERATOR_KEY } = process.env;
const COACH_URL = (process.env.COACH_URL || "http://localhost:4021").replace(/\/+$/, "");
const MAX_PRICE_TINYBARS = Number(process.env.MAX_PRICE_TINYBARS || 100_000_000); // the agent's spend cap: 1 HBAR
const MAX_ATTEMPTS = 15;
const question = process.argv.slice(2).join(" ") || "How should I price my product?";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (step, msg) => console.log(`[${step}] ${msg}`);
const fail = (msg) => { console.error(msg); process.exit(1); };

if (!HEDERA_OPERATOR_ID || !HEDERA_OPERATOR_KEY) fail("Missing HEDERA_OPERATOR_ID / HEDERA_OPERATOR_KEY in .env (see .env.example).");
if (!(MAX_PRICE_TINYBARS > 0)) fail("MAX_PRICE_TINYBARS must be a positive number.");
let operatorKey;
try { operatorKey = PrivateKey.fromStringDer(HEDERA_OPERATOR_KEY); }
catch { fail("HEDERA_OPERATOR_KEY is not a DER-encoded private key (portal.hedera.com shows it as 'DER Encoded')."); }

const url = `${COACH_URL}/api/coach?q=${encodeURIComponent(question)}`;
// The proof headers work like a bearer token until redeemed, so never send them in clear text off this machine.
const { protocol, hostname } = new URL(url);
if (protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(hostname)) fail(`Refusing to send payment proofs over ${protocol} to ${hostname}; use https.`);

// 1. Ask without paying, and read the terms.
log("1/4", `GET ${url}`);
const first = await fetch(url);
if (first.status !== 402) fail(`Expected 402, got ${first.status}: ${await first.text()}`);
const terms = (await first.json()).accepts?.[0];
if (terms?.scheme !== "hedera-transfer" || terms.network !== "hedera-testnet" || terms.asset !== "HBAR" || !terms.extra?.memo) {
  fail(`Unsupported payment terms: ${JSON.stringify(terms)}`);
}
const price = Number(terms.maxAmountRequired);
log("2/4", `402 Payment Required: ${price} tinybar to ${terms.payTo} on ${terms.network}`);
if (!(price > 0 && price <= MAX_PRICE_TINYBARS)) fail(`Price ${price} is outside the agent's cap of ${MAX_PRICE_TINYBARS} tinybar; not paying.`);

// 2. Pay on Hedera testnet, with the quote's memo (binds the payment to this 402 and keeps it fresh).
const client = Client.forTestnet().setOperator(HEDERA_OPERATOR_ID, operatorKey);
const amount = Hbar.from(price, HbarUnit.Tinybar);
let txId;
try {
  const resp = await new TransferTransaction()
    .addHbarTransfer(HEDERA_OPERATOR_ID, amount.negated())
    .addHbarTransfer(terms.payTo, amount)
    .setTransactionMemo(terms.extra.memo)
    .execute(client);
  const receipt = await resp.getReceipt(client);
  txId = resp.transactionId.toString();
  log("3/4", `Paid: ${receipt.status} — tx ${txId}`);
} catch (e) {
  client.close();
  fail(`Payment failed on Hedera: ${e.status ?? e.message}. Check HEDERA_OPERATOR_ID/KEY and the account balance.`);
}
client.close();

// Prove we are the payer: sign the canonical tx id with the paying account's key. The id is public
// on-chain; this signature goes only to the server, so a watcher cannot redeem the payment first.
const signature = Buffer.from(operatorKey.sign(Buffer.from(normaliseTxId(txId)))).toString("hex");

// 3. Retry with proof. The mirror node lags consensus by a few seconds, so "not found yet" is retryable.
for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
  let res;
  try {
    res = await fetch(url, { headers: { "X-PAYMENT": txId, "X-PAYMENT-SIGNATURE": signature } });
  } catch (e) { // network error after paying (reset, DNS, cold start): transient, so keep the paid call alive
    log("...", `network error: ${e.cause?.code ?? e.message} (attempt ${attempt}/${MAX_ATTEMPTS}); retrying in 2s`);
    await sleep(2000);
    continue;
  }
  const body = (await res.json().catch(() => null)) ?? {};
  if (res.status === 200) {
    log("4/4", `200 OK (answered by ${body.source}) — ${body.answer}`);
    console.log("X-PAYMENT-RESPONSE:", res.headers.get("x-payment-response"));
    process.exit(0);
  }
  // Rate-limited or not yet visible: wait rather than abandon a paid call. Current servers judge the quote at
  // consensus time and accept proofs for 30 min after it; older ones (0002891) allow 10 min from the quote.
  const next = retryDecision(res.status, body, res.headers.get("retry-after"));
  if (!next.retry) fail(`Payment rejected (${res.status} ${body.code ?? ""}): ${body.error}`);
  log("...", `${body.error ?? `HTTP ${res.status}`} (attempt ${attempt}/${MAX_ATTEMPTS}); retrying in ${next.waitS}s`);
  await sleep(next.waitS * 1000);
}
fail("Gave up waiting for the server to verify the payment.");
