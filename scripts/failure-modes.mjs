// Replays the three things Coach got wrong first, against the current code, with a stub mirror node.
// No network, no keys, no HBAR.   Run: npm run failure-modes
//
//   1. Paid, then quit (15:32 UTC, Dec 7 2026): the agent paid 0.0.11768477@1796657515.001573189, the server
//      answered an old-style 402 "transaction not found on mirror node (yet)" with no `retryable` flag, and the
//      agent gave up on a call it had already paid for. It was redeemed by hand.
//   2. Payee "0.0.05005": the mirror prints "0.0.5005", ids were compared as strings, so every payment
//      looked underpaid and every payer lost their call.
//   3. One payment, many calls: "0.0.9-1-50", "0.0.09-1-50" and "0.0.9@1.000000050" are one transaction,
//      but were three different replay-store keys.
import { createApp } from "../src/app.mjs";
import { loadConfig } from "../src/config.mjs";
import { retryDecision } from "../src/retry.mjs";
import { NOW, memoB64, proof, quietLog, stubMirror, testConfig, txRecord } from "../test/helpers.mjs";

let failed = 0;
const check = (label, ok, detail = "") => { console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` (${detail})` : ""}`); if (!ok) failed++; };

async function serve(config, mirror) {
  let current = mirror;
  const { server } = createApp(config, { fetch: (...a) => current(...a), now: () => NOW + 10, log: quietLog });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, server, setMirror: (m) => { current = m; } };
}

console.log("\n1. Paid, then quit");
{
  const old402 = { error: "transaction not found on mirror node (yet)" }; // the 0002891 server's body: no `retryable`
  check("the agent retries an old-style 'not found' 402 instead of abandoning a paid call", retryDecision(402, old402).retry === true);
  check("…and a 429 without a flag", retryDecision(429, {}, "5").retry === true);
  check("…but not a genuine rejection", retryDecision(402, { error: "payment already used" }).retry === false);

  // End to end: the mirror lags for the first two attempts; the paying agent's loop keeps going and is served.
  const app = await serve(testConfig(), stubMirror({ records: null }));
  const p = proof("0.0.9-1-1532");
  let attempts = 0, status = 0;
  for (; attempts < 6 && status !== 200; attempts++) {
    if (attempts === 2) app.setMirror(stubMirror());
    const r = await fetch(`${app.base}/api/coach?q=x`, { headers: { "x-payment": p.txId, "x-payment-signature": p.signature } });
    status = r.status;
    if (status !== 200 && !retryDecision(status, await r.json().catch(() => ({}))).retry) break;
  }
  check("a paid call survives mirror lag and is served", status === 200, `${attempts} attempts`);
  app.server.close();
}

console.log("\n2. Payee configured as 0.0.05005");
{
  const config = loadConfig({ HEDERA_PAYEE_ACCOUNT: "0.0.05005", PRICE_TINYBARS: "100", NONCE_SECRET: "failure-mode-secret-123", USED_TXIDS_FILE: testConfig().usedTxIdsFile, SPEND_STATE_FILE: testConfig().spend.stateFile }, { warn() {} });
  check("the payee is canonicalised at boot", config.payee === "0.0.5005", config.payee);
  const app = await serve(config, stubMirror());
  const terms = (await (await fetch(`${app.base}/api/coach`)).json()).accepts[0];
  app.setMirror(stubMirror({ records: [txRecord({ memo: memoB64(terms.extra.memo), to: "0.0.5005" })] }));
  const p = proof("0.0.9-1-5005");
  const r = await fetch(`${app.base}/api/coach?q=x`, { headers: { "x-payment": p.txId, "x-payment-signature": p.signature } });
  check("a full payment to the mirror's spelling of the payee is served, not 'underpaid'", r.status === 200, String(r.status));
  app.server.close();
}

console.log("\n3. One payment, many calls");
{
  const app = await serve(testConfig(), stubMirror());
  const served = [];
  for (const id of ["0.0.9-1-50", "0.0.09-1-50", "00.0.9-1-50", "0.0.9@1.000000050", " 0.0.9-1-000000050 "]) {
    const p = proof(id);
    const r = await fetch(`${app.base}/api/coach?q=x`, { headers: { "x-payment": p.txId, "x-payment-signature": p.signature } });
    if (r.status === 200) served.push(id);
  }
  check("five spellings of one transaction buy exactly one call", served.length === 1, `served: ${served.join(" | ")}`);
  app.server.close();
}

console.log(failed ? `\n${failed} failure mode(s) reproduced: REGRESSION` : "\nAll three failure modes stay fixed.");
process.exit(failed ? 1 : 0);
