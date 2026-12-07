// Coach x402 on Hedera — a pay-per-call agent endpoint settled in HBAR on Hedera testnet.
// Run: npm start   (reads .env if present; see .env.example)
import { loadConfig } from "./src/config.mjs";
import { createApp } from "./src/app.mjs";
import { createLedger, hcsSubmitter } from "./src/ledger.mjs";
import { createCoachScheme, parsePrivateKey } from "./src/wallet.mjs";

let config;
try {
  config = loadConfig();
} catch (e) {
  console.error(e.message);
  process.exit(1);
}

let scheme = null, ledger = null;
try {
  if (config.coachKey) {
    scheme = createCoachScheme({ account: config.payee, key: config.coachKey, network: config.spend.x402Network });
    if (config.ledgerTopicId) {
      const keyDer = parsePrivateKey(config.coachKey).toStringDer();
      ledger = createLedger({ topicId: config.ledgerTopicId, submit: hcsSubmitter({ account: config.payee, keyDer, topicId: config.ledgerTopicId }) });
    }
  }
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
const { server, policy } = createApp(config, { scheme, ledger });
server.listen(config.port, () => {
  console.log(`Coach x402 on Hedera listening on http://localhost:${config.port} (payTo ${config.payee}, ` +
    `price ${config.priceTinybar} tinybar, Gemini ${config.gemini.apiKey ? config.gemini.model : "off: template answers"}, ` +
    `buys inputs: ${scheme ? `yes, from ${config.inputSellers.join(", ")}` : "no (COACH_ACCOUNT_KEY unset)"})`);
});

// Render sends SIGTERM on deploy; finish in-flight requests, then release the spend-state lock and exit. The
// lock is released only once no purchase can still be settling; on the timeout path it is left to go stale
// (2 min), so the next instance never shares the state file with one still writing it.
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    server.close(() => { policy.release(); process.exit(0); });
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
