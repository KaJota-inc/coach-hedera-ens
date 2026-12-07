// All configuration, read once and validated at boot.
// A bad value stops the server instead of quietly weakening a payment check:
// e.g. a non-numeric PRICE_TINYBARS used to become NaN, and `paid < NaN` is false, so any amount passed.
import { randomBytes } from "node:crypto";

export const NETWORK = "hedera-testnet";
export const MEMO_PREFIX = "coach-x402:";
export const SPEND_MEMO_PREFIX = "coach-spend:"; // Coach buying one of its own inputs
// ERC-8004 IdentityRegistry on Hedera testnet (chain 296), contract 0.0.7919997.
export const ERC8004_REGISTRY = "eip155:296:0x8004A818BFB912233c491871b3d84c89A494BD9e";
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
  // Team accounts are excluded from revenue and receive sweeps, so neither Coach itself nor a system account
  // (fee collection 0.0.98, staking rewards 0.0.800, nodes) may be one: that would hide fees or rewards.
  const teamAccounts = () => {
    const ids = accountList("TEAM_ACCOUNTS", env.TEAM_ACCOUNTS);
    for (const id of ids) {
      if (!ACCOUNT_ID.test(id)) continue; // already reported as invalid
      if (!id.startsWith("0.0.")) errors.push(`TEAM_ACCOUNTS ${id} is not a shard 0, realm 0 account (Hedera testnet uses 0.0.x)`);
      else if (id === payee) errors.push(`TEAM_ACCOUNTS must not include Coach's own account ${id}`);
      else if (Number(id.split(".")[2]) <= 1000) errors.push(`TEAM_ACCOUNTS has a system account ${id} (0.0.1-0.0.1000)`);
    }
    return ids;
  };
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
    teamAccounts: teamAccounts(),
    inputSellers: accountList("INPUT_SELLERS", env.INPUT_SELLERS), // accounts Coach buys its inputs from
    ledgerTopicId: accountList("LEDGER_TOPIC_ID", env.LEDGER_TOPIC_ID)[0] ?? null, // HCS topic for Coach's ledger
    publicUrl: (env.PUBLIC_URL ?? "").trim().replace(/\/+$/, "") || null,  // e.g. https://kajota-hub.onrender.com/coach-hedera
    agentId: env.AGENT_ID ? int("AGENT_ID", null) : null,                  // ERC-8004 agentId, once registered
    // Coach spending its own HBAR on inputs (see spend-policy.mjs). Off unless COACH_ACCOUNT_KEY is set.
    spend: {
      x402Network: "hedera:testnet",
      inputUrl: env.INPUT_URL || "https://api.rhizo.reza.dev/v1/chat/completions",
      inputModel: env.INPUT_MODEL || "nvidia/nemotron-3.5-bolt",
      maxPerCallTinybar: int("SPEND_MAX_PER_CALL_TINYBAR", 8_000_000),     // 0.08 HBAR
      dailyCapTinybar: int("SPEND_DAILY_CAP_TINYBAR", 100_000_000),        // 1 HBAR a day
      reserveFloorTinybar: int("SPEND_RESERVE_FLOOR_TINYBAR", 100_000_000), // keep 1 HBAR: below it, stop buying
      shutdownFloorTinybar: int("SHUTDOWN_FLOOR_TINYBAR", 20_000_000),      // below 0.2 HBAR, stop quoting
      overheadTinybar: int("LEDGER_OVERHEAD_TINYBAR", 1_000_000),           // HCS ledger messages per call
      priceMaxTinybar: int("PRICE_MAX_TINYBARS", 50_000_000),
      marginBps: int("PRICE_MARGIN_BPS", 3_000),                            // +30% over input + overhead
      stateFile: env.SPEND_STATE_FILE || "./data/spend.json",
      paused: /^(1|true|yes)$/i.test(env.PAUSED ?? ""),
    },
    gemini: {
      apiKey: env.GEMINI_API_KEY || null,
      model: env.GEMINI_MODEL || "gemini-2.5-flash",
      timeoutMs: int("GEMINI_TIMEOUT_MS", 8000),
    },
  };

  const coachKey = (env.COACH_ACCOUNT_KEY ?? "").trim() || null;
  const s = config.spend;
  if (coachKey && !config.inputSellers.length) errors.push("COACH_ACCOUNT_KEY is set but INPUT_SELLERS is empty: Coach would have no seller it may pay");
  if (!(s.shutdownFloorTinybar < s.reserveFloorTinybar)) errors.push("SHUTDOWN_FLOOR_TINYBAR must be below SPEND_RESERVE_FLOOR_TINYBAR");
  if (!(config.priceTinybar <= s.priceMaxTinybar)) errors.push("PRICE_MAX_TINYBARS must be at least PRICE_TINYBARS");
  if (!(s.maxPerCallTinybar <= s.dailyCapTinybar)) errors.push("SPEND_MAX_PER_CALL_TINYBAR must not exceed SPEND_DAILY_CAP_TINYBAR");
  try { new URL(s.inputUrl); if (!s.inputUrl.startsWith("https://")) throw new Error(); } catch { errors.push("INPUT_URL must be an https URL"); }
  if (config.publicUrl && !/^https:\/\/[^\s?#]+$/.test(config.publicUrl)) errors.push("PUBLIC_URL must be an https URL without query or fragment");

  if (errors.length) throw new Error(`Invalid configuration:\n  - ${errors.join("\n  - ")}`);
  if (!config.nonceSecret) {
    config.nonceSecret = randomBytes(32).toString("hex");
    warn("NONCE_SECRET not set: using a random one, so quotes issued before a restart will be rejected.");
  }
  config.gemini = Object.freeze(config.gemini);
  config.spend = Object.freeze(config.spend);
  // The key is non-enumerable: JSON.stringify(config), spreads and logs never include it.
  Object.defineProperty(config, "coachKey", { value: coachKey, enumerable: false });
  config.teamAccounts = Object.freeze(config.teamAccounts);
  config.inputSellers = Object.freeze(config.inputSellers);
  return Object.freeze(config);
}
