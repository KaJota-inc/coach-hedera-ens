// Shared fixtures: a test config, keys, signed proofs, and a stub Hedera mirror node.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrivateKey } from "@hashgraph/sdk";
import { loadConfig } from "../src/config.mjs";
import { createNonces } from "../src/payments.mjs";
import { normaliseTxId } from "../src/txid.mjs";

export const PAYEE = "0.0.5005";
export const PRICE = 100;
export const NOW = 1_800_000_000; // seconds
export const SECRET = "test-secret-0123456789";
export const quietLog = { log() {}, warn() {}, error() {} };

export const tmpFile = (name = "used.json") => join(mkdtempSync(join(tmpdir(), "coach-test-")), name);

export function testConfig(env = {}) {
  return loadConfig({
    HEDERA_PAYEE_ACCOUNT: PAYEE, PRICE_TINYBARS: String(PRICE), NONCE_SECRET: SECRET, USED_TXIDS_FILE: tmpFile(), SPEND_STATE_FILE: tmpFile("spend.json"), ...env,
  }, { warn() {} });
}

export const payerKey = PrivateKey.generateECDSA();
export const otherKey = PrivateKey.generateECDSA();
export const nonceAt = (t = NOW, { secret = SECRET, payee = PAYEE, price = PRICE } = {}) => createNonces({ secret, payee, ttlS: 600 }).issue(t, price);
export const memoB64 = (text = `coach-x402:${nonceAt()}`) => Buffer.from(text).toString("base64");

export const sign = (txId, key = payerKey) => Buffer.from(key.sign(Buffer.from(normaliseTxId(txId)))).toString("hex");
export const proof = (txId, key = payerKey) => ({ txId, signature: sign(txId, key) });

// One mirror-node transaction record (transaction_id is filled in by the stub from the requested id).
export function txRecord({ result = "SUCCESS", amount = PRICE, ts = NOW + 5, memo = memoB64(), to = PAYEE, ...rest } = {}) {
  return {
    result, consensus_timestamp: `${ts}.000000001`, memo_base64: memo, nonce: 0, scheduled: false,
    transfers: [{ account: to, amount }, { account: "0.0.9", amount: -amount }], ...rest,
  };
}

// Stub mirror node. Like the real one, it resolves leading-zero id variants and answers with the canonical
// transaction_id. `records` is the list served for /transactions/{id}; null → 404.
export function stubMirror({ records = [txRecord()], key = payerKey, keyType = "ECDSA_SECP256K1", status = 200,
  accountStatus = 200, delay = 0, feed = [] } = {}) {
  const calls = [];
  const json = (s, body) => ({ status: s, ok: s >= 200 && s < 300, json: async () => body });
  const fetchImpl = async (url) => {
    calls.push(url);
    if (delay) await new Promise((r) => setTimeout(r, delay));
    if (url.includes("/api/v1/accounts/")) {
      const keyHex = typeof key === "string" ? key : key.publicKey.toStringRaw();
      return json(accountStatus, { key: { _type: keyType, key: keyHex } });
    }
    if (url.includes("/api/v1/transactions?")) return json(200, { transactions: feed });
    const id = normaliseTxId(decodeURIComponent(url.split("/api/v1/transactions/")[1]));
    if (records === null) return json(404, { _status: { messages: [{ message: "Not found" }] } });
    return json(status, { transactions: records.map((r) => ({ transaction_id: id, ...r })) });
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}
