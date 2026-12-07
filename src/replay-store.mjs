// Replay guard: the set of redeemed transaction ids (persisted to a JSON file) plus in-flight
// reservations (memory only). Ids must already be canonical (see txid.mjs).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { normaliseTxId } from "./txid.mjs";

export function createReplayStore(file, { log = console } = {}) {
  const redeemed = new Set(load(file, log).map((id) => normaliseTxId(id) ?? id)); // canonicalise older entries
  const pending = new Set();

  // Best effort: a failed write must not fail a call the payer has already paid for. The in-memory set
  // still guards this process, and the freshness window bounds the exposure after a restart.
  function persist() {
    try {
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify([...redeemed]));
      renameSync(tmp, file); // atomic replace: a crash mid-write never leaves a truncated file
    } catch (e) {
      log.error(`Could not persist redeemed tx ids to ${file}: ${e.message}`);
    }
  }

  return {
    isRedeemed: (txId) => redeemed.has(txId),
    // Synchronous check-and-set: of several concurrent redemptions of one id, exactly one gets `true`.
    reserve(txId) {
      if (redeemed.has(txId) || pending.has(txId)) return false;
      pending.add(txId);
      return true;
    },
    release: (txId) => { pending.delete(txId); },
    redeem(txId) {
      redeemed.add(txId);
      pending.delete(txId);
      persist();
    },
  };
}

function load(file, log) {
  if (!existsSync(file)) return [];
  try {
    const ids = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) throw new Error("not an array of tx ids");
    return ids;
  } catch (e) {
    // Booting beats refusing to serve; the freshness window (MAX_PAYMENT_AGE_S) bounds what can be replayed.
    log.error(`Could not read ${file} (${e.message}); starting with an empty replay list.`);
    return [];
  }
}
