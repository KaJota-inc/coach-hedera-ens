// Coach's spending rules. Every purchase passes through authorise() synchronously, before anything is
// signed, so concurrent purchases cannot jointly breach a cap. Caps fail closed: an unknown balance, an
// unknown seller or an unparseable amount means no purchase.
//
//   seller allow-list      only INPUT_SELLERS accounts, only HBAR, only the configured network
//   per-call cap           SPEND_MAX_PER_CALL_TINYBAR
//   daily cap              SPEND_DAILY_CAP_TINYBAR (UTC day), persisted, so a restart does not reset it
//   reserve floor          never let the balance (minus in-flight and just-settled spend) drop below it
//   real gain only         never pay more for an input than the call it serves earned, less ledger overhead
//
// Modes: "active" buys inputs; "frugal" stops buying and answers from the free fallback; "shutdown" stops
// quoting entirely (PAUSED=1, or the balance is below the hard floor needed to keep its own ledger honest).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const HBAR_ASSET = "0.0.0";
const BALANCE_LAG_MS = 60_000; // the mirror node shows a settled purchase in the balance only after a few seconds
const RECENT = 50;

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

export function createSpendPolicy({
  network, allowedPayTo, maxPerCallTinybar, dailyCapTinybar, reserveFloorTinybar, shutdownFloorTinybar,
  overheadTinybar = 0, paused = false, stateFile, now = Date.now, log = console,
}) {
  const allowed = new Set(allowedPayTo);
  let state = load() ?? fresh();
  let inFlight = 0;
  const settledRecently = []; // [{ at, amount }]

  function fresh() { return { day: dayOf(now()), spentTinybar: 0, purchases: [], lastInputCostTinybar: null }; }
  function load() {
    if (!stateFile) return null;
    try {
      const s = JSON.parse(readFileSync(stateFile, "utf8"));
      return Number.isSafeInteger(s.spentTinybar) && typeof s.day === "string" ? s : null;
    } catch { return null; }
  }
  function persist() {
    if (!stateFile) return;
    try {
      mkdirSync(dirname(stateFile), { recursive: true });
      writeFileSync(`${stateFile}.tmp`, JSON.stringify(state));
      renameSync(`${stateFile}.tmp`, stateFile);
    } catch (e) { log.error(`spend state not persisted: ${e.message}`); }
  }
  function roll() {
    const d = dayOf(now());
    if (state.day !== d) { state = { ...fresh(), lastInputCostTinybar: state.lastInputCostTinybar }; persist(); }
  }
  const recentlySettled = () => {
    const cutoff = now() - BALANCE_LAG_MS;
    while (settledRecently.length && settledRecently[0].at < cutoff) settledRecently.shift();
    return settledRecently.reduce((s, x) => s + x.amount, 0);
  };
  const amountOf = (r) => (/^\d{1,15}$/.test(String(r?.amount)) ? Number(r.amount) : NaN);

  // The x402 PaymentPolicy: which of a seller's offers Coach may even consider.
  function select(requirements) {
    return (requirements ?? []).filter((r) => r.scheme === "exact" && r.network === network && r.asset === HBAR_ASSET &&
      allowed.has(r.payTo) && amountOf(r) > 0 && amountOf(r) <= maxPerCallTinybar);
  }

  function mode(balanceTinybar) {
    roll();
    if (paused) return { mode: "shutdown", reason: "paused by the operator" };
    if (!Number.isFinite(balanceTinybar)) return { mode: "frugal", reason: "balance unknown" };
    if (balanceTinybar < shutdownFloorTinybar) return { mode: "shutdown", reason: "balance below the hard floor" };
    if (balanceTinybar - inFlight - recentlySettled() < reserveFloorTinybar + maxPerCallTinybar) return { mode: "frugal", reason: "balance near the reserve floor" };
    if (state.spentTinybar + inFlight + maxPerCallTinybar > dailyCapTinybar) return { mode: "frugal", reason: "daily spend cap reached" };
    return { mode: "active" };
  }

  // Reserve the spend, or say why not. The ticket MUST be settled exactly once.
  function authorise({ payTo, amount, balanceTinybar, revenueTinybar }) {
    roll();
    const no = (reason) => ({ ok: false, reason });
    if (paused) return no("paused");
    if (!allowed.has(payTo)) return no("seller_not_allowed");
    if (!(Number.isSafeInteger(amount) && amount > 0)) return no("bad_amount");
    if (amount > maxPerCallTinybar) return no("over_per_call_cap");
    if (!(Number.isSafeInteger(revenueTinybar) && amount + overheadTinybar <= revenueTinybar)) return no("unprofitable");
    if (state.spentTinybar + inFlight + amount > dailyCapTinybar) return no("daily_cap");
    if (!Number.isFinite(balanceTinybar)) return no("balance_unknown");
    if (balanceTinybar - inFlight - recentlySettled() - amount < reserveFloorTinybar) return no("reserve_floor");
    inFlight += amount;
    let open = true;
    return {
      ok: true,
      // status: "paid" (settled on-chain), "not_paid" (definitely never submitted), "unknown" (counted as paid).
      settle({ status, txId = null }) {
        if (!open) return;
        open = false;
        inFlight -= amount;
        if (status === "not_paid") return;
        roll();
        state.spentTinybar += amount;
        state.lastInputCostTinybar = amount;
        state.purchases = [...state.purchases, { at: new Date(now()).toISOString(), payTo, amount, txId, status }].slice(-RECENT);
        settledRecently.push({ at: now(), amount });
        persist();
      },
    };
  }

  // What the seller quoted last time, even if Coach did not buy (seen in select); used for adaptive pricing.
  function observeQuote(amount) {
    if (Number.isSafeInteger(amount) && amount > 0 && state.lastInputCostTinybar !== amount) { state.lastInputCostTinybar = amount; persist(); }
  }

  const status = () => {
    roll();
    return { day: state.day, spentTinybar: state.spentTinybar, dailyCapTinybar, inFlightTinybar: inFlight,
      lastInputCostTinybar: state.lastInputCostTinybar, recentPurchases: state.purchases.slice(-5) };
  };

  return { select, authorise, mode, observeQuote, status, maxPerCallTinybar, lastInputCost: () => state.lastInputCostTinybar };
}

// Price a call so that buying its input still leaves a margin: (input + overhead) × (1 + margin), clamped to
// [floor, max]. With no observed input cost yet, the floor price applies.
export function adaptivePrice({ floorTinybar, maxTinybar, inputCostTinybar, overheadTinybar, marginBps }) {
  if (!Number.isSafeInteger(inputCostTinybar) || inputCostTinybar <= 0) return floorTinybar;
  const target = Math.ceil(((inputCostTinybar + overheadTinybar) * (10_000 + marginBps)) / 10_000);
  return Math.min(maxTinybar, Math.max(floorTinybar, target));
}
