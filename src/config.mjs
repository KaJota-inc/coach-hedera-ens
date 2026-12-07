// All configuration, read once and validated at boot.
// A bad value stops the server instead of quietly weakening a payment check:
// e.g. a non-numeric PRICE_TINYBARS used to become NaN, and `paid < NaN` is false, so any amount passed.
import { randomBytes } from "node:crypto";

export const NETWORK = "hedera-testnet";
export const MEMO_PREFIX = "coach-x402:";
export const SPEND_MEMO_PREFIX = "coach-spend:"; // Coach buying one of its own inputs
export const SWEEP_MEMO_PREFIX = "coach-sweep:"; // a withdrawal to the owner: not a cost
const ACCOUNT_ID = /^\d{1,20}\.\d{1,20}\.\d{1,20}$/;
// The mirror prints ids without leading zeros and amounts are matched by string, so "0.0.05005" must become "0.0.5005".
const canonicalAccount = (id) => (ACCOUNT_ID.test(id) ? id.split(".").map((p) => BigInt(p).toString()).join(".") : id);

export function loadConfig(env = process.env, { warn = console.warn } = {}) {
  const errors = [];
  const int = (name, fallback) => {
    const raw = (env[name] ?? "").trim();
    if (raw === "") return fallback;
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1) {
      errors.push(`${name} must be a positive integer (got "${raw}")`);
      return fallback;
    }
    return n;
  };
  const accountList = (name, raw) => {
    const ids = (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    for (const id of ids) if (!ACCOUNT_ID.test(id)) errors.push(`${name} has an invalid account id "${id}"`);
    return ids.map(canonicalAccount);
  };

  const payee = canonicalAccount((env.HEDERA_PAYEE_ACCOUNT ?? "").trim());
  if (!ACCOUNT_ID.test(payee) || payee === "0.0.0") {
    errors.push("HEDERA_PAYEE_ACCOUNT must be the Hedera account id Coach is paid into, e.g. 0.0.1234 (create one with: npm run setup-payee)");
  } else if (Number(payee.split(".")[2]) <= 1000) {
    errors.push(`HEDERA_PAYEE_ACCOUNT ${payee} is a system account (0.0.1-0.0.1000), where fees or rewards could look like payments`);
  }

  const mirrorUrl = (env.HEDERA_MIRROR || "https://testnet.mirrornode.hedera.com").replace(/\/+$/, "");
  try { new URL(mirrorUrl); } catch { errors.push(`HEDERA_MIRROR is not a URL ("${mirrorUrl}")`); }

  let nonceSecret = env.NONCE_SECRET ?? "";
  if (nonceSecret === "change-me") {
    errors.push("NONCE_SECRET is the .env.example placeholder; set a long random secret (openssl rand -hex 32), or quotes are forgeable");
  } else if (nonceSecret && nonceSecret.length < 16) {
    errors.push("NONCE_SECRET must be at least 16 characters");
  }

  const config = {
    port: int("PORT", 4021),
    payee,
    priceTinybar: int("PRICE_TINYBARS", 10_000_000), // 0.1 HBAR
    mirrorUrl,
    nonceSecret,
    nonceTtlS: int("NONCE_TTL_S", 600),              // a 402 quote is valid for 10 minutes
    maxPaymentAgeS: int("MAX_PAYMENT_AGE_S", 1800),  // redeem within 30 min of consensus (room for mirror lag and retries)
    usedTxIdsFile: env.USED_TXIDS_FILE || "./data/used-txids.json",
    proofsPerMinute: int("PROOFS_PER_MIN", 30),      // per client IP; the agent needs at most ~15/min
    trustProxy: /^(1|true|yes)$/i.test(env.TRUST_PROXY ?? ""),
    teamAccounts: accountList("TEAM_ACCOUNTS", env.TEAM_ACCOUNTS),
    inputSellers: accountList("INPUT_SELLERS", env.INPUT_SELLERS), // accounts Coach buys its inputs from
    gemini: {
      apiKey: env.GEMINI_API_KEY || null,
      model: env.GEMINI_MODEL || "gemini-2.5-flash",
      timeoutMs: int("GEMINI_TIMEOUT_MS", 8000),
    },
  };

  if (errors.length) throw new Error(`Invalid configuration:\n  - ${errors.join("\n  - ")}`);
  if (!config.nonceSecret) {
    config.nonceSecret = randomBytes(32).toString("hex");
    warn("NONCE_SECRET not set: using a random one, so quotes issued before a restart will be rejected.");
  }
  config.gemini = Object.freeze(config.gemini);
  config.teamAccounts = Object.freeze(config.teamAccounts);
  config.inputSellers = Object.freeze(config.inputSellers);
  return Object.freeze(config);
}
