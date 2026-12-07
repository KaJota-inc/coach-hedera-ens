// Coach x402 on Hedera — a pay-per-call agent endpoint settled in HBAR on Hedera testnet.
// Run: npm start   (reads .env if present; see .env.example)
import { loadConfig } from "./src/config.mjs";
import { createApp } from "./src/app.mjs";

let config;
try {
  config = loadConfig();
} catch (e) {
  console.error(e.message);
  process.exit(1);
}

const { server } = createApp(config);
server.listen(config.port, () => {
  console.log(`Coach x402 on Hedera listening on http://localhost:${config.port} (payTo ${config.payee}, ` +
    `price ${config.priceTinybar} tinybar, Gemini ${config.gemini.apiKey ? config.gemini.model : "off: template answers"})`);
});

// Render sends SIGTERM on deploy; finish in-flight requests, then exit.
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
