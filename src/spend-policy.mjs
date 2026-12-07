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
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { performance } from "node:perf_hooks";
import { basename, dirname } from "node:path";

const HBAR_ASSET = "0.0.0";
const BALANCE_LAG_MS = 60_000; // the mirror node shows a settled purchase in the balance only after a few seconds
const RECENT = 50;
const SAVE_RETRY_MS = 5_000; // while the disk cannot be written, retry at most this often
const LOCK_STALE_MS = 120_000; // a foreign lock left unchanged this long (by OUR monotonic clock) is dead
const LOCK_BEAT_MS = 30_000;

// Is a process on this host alive? EPERM means it exists but is not ours to signal: alive.
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } }

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

export function createSpendPolicy({
  network, allowedPayTo, selfAccount = null, maxPerCallTinybar, dailyCapTinybar, reserveFloorTinybar, shutdownFloorTinybar,
  overheadTinybar = 0, paused = false, stateFile, now = Date.now, log = console,
  // Injectable for tests: the monotonic clock, and who this instance is (host, pid, id, and how to tell if a pid lives).
  monotonic = () => performance.now(), instance = {},
}) {
  const me = { host: hostname(), pid: process.pid, id: randomUUID(), alive: pidAlive, ...instance };
  const allowed = new Set(allowedPayTo);
  let unsaved = false; // the last write of the state failed: a restart would forget today's spend, so stop buying
  let lastAttempt = -Infinity;
  let inFlight = 0;
  let nextTicket = 0;
  let warnedAhead = false;
  const settledRecently = []; // [{ at, amount }]
  // One instance per state file: each keeps its spend in memory, so two writers would each get a full budget.
  // The lock is taken BEFORE the state counts for anything, the state is re-read from disk on every
  // acquisition (another instance may have spent since this one booted), and only the holder writes the file.
  // Liveness never compares another machine's timestamp with this clock (skewed clocks made each instance think
  // the other's lock stale): a holder on this host is alive while its pid is; one on another host is dead only
  // once its heartbeat counter has stood still for LOCK_STALE_MS of this instance's monotonic clock. Heartbeats
  // run on a timer, so an idle holder still looks alive. Best effort, not a distributed lock: it guards against a
  // second process started by mistake, not an adversary, nor a holder whose event loop is blocked for minutes.
  const lockFile = stateFile ? `${stateFile}.lock` : null;
  const lockToken = `${me.host}:${me.pid}:${me.id}`;
  let lockHeld = false, lastBeat = -Infinity, lockProblem = null, beatSeq = 0;
  let seen = { key: null, since: 0 }; // the foreign lock content last observed, and since when (monotonic)
  const bootWall = now(), bootMono = monotonic();
  let state = load(); // a read-only view until the lock is ours
  if (lockFile) acquireLock(); else { recoverPending(); persist(); }
  const beatTimer = lockFile ? setInterval(() => { if (lockHeld) checkLock(); }, LOCK_BEAT_MS) : null;
  beatTimer?.unref?.();

  function fresh() { return { day: dayOf(now()), spentTinybar: 0, purchases: [], lastInputCostTinybar: null, pending: [] }; }
  // Missing file: a fresh day. A file that exists but cannot be trusted fails CLOSED: today counts as fully
  // spent (frugal until the next UTC day), never as zero, which would hand out a second daily budget.
  function load() {
    if (!stateFile) return fresh();
    let raw;
    try { raw = readFileSync(stateFile, "utf8"); } catch (e) { return e.code === "ENOENT" ? fresh() : corrupt(e.message); }
    try {
      const s = JSON.parse(raw);
      const str = (x) => typeof x === "string";
      const ok = str(s?.day) && /^\d{4}-\d{2}-\d{2}$/.test(s.day) && Number.isSafeInteger(s.spentTinybar) && s.spentTinybar >= 0 &&
        Array.isArray(s.purchases) && (s.lastInputCostTinybar === null || (Number.isSafeInteger(s.lastInputCostTinybar) && s.lastInputCostTinybar > 0)) &&
        (s.pending === undefined || (Array.isArray(s.pending) && s.pending.every((x) =>
          Number.isSafeInteger(x?.amount) && x.amount > 0 && str(x.id) && str(x.payTo) && str(x.at))));
      return ok ? { ...s, pending: s.pending ?? [] } : corrupt("invalid fields");
    } catch (e) { return corrupt(e.message); }
  }
  function corrupt(why) {
    log.error(`spend state ${stateFile} unreadable (${why}): treating today as fully spent`);
    // Copy, never move: the untrusted file must stay in place until persist() atomically replaces it, or a
    // failed write (full disk, crash) would leave no file, and the next boot would read that as a fresh day.
    // Only the first copy is kept, so a crash loop cannot fill the disk with copies.
    try {
      const prefix = `${basename(stateFile)}.corrupt-`;
      if (!readdirSync(dirname(stateFile)).some((f) => f.startsWith(prefix))) copyFileSync(stateFile, `${stateFile}.corrupt-${now()}`);
    } catch { /* unreadable: nothing to keep */ }
    return { ...fresh(), spentTinybar: dailyCapTinybar };
  }
  // Only the lock holder writes. Returns whether the state is on disk.
  function persist() {
    if (!stateFile) return true;
    if (!owns()) return false;
    try {
      mkdirSync(dirname(stateFile), { recursive: true });
      writeFileSync(`${stateFile}.${me.id}.tmp`, JSON.stringify(state)); // per instance: no shared temp file
      renameSync(`${stateFile}.${me.id}.tmp`, stateFile);
      if (unsaved) log.warn?.("spend state saved again: buying may resume");
      unsaved = false;
      return true;
    } catch (e) {
      if (!unsaved) log.error(`spend state not persisted, buying stops until it is: ${e.message}`); // once per outage
      unsaved = true;
      return false;
    }
  }
  // While unsaved, retry the save (throttled: the 402 quote path calls mode() on every request).
  function retrySave() {
    if (now() < lastAttempt) lastAttempt = -Infinity; // the clock stepped back: do not stall recovery
    if (!unsaved || now() - lastAttempt < SAVE_RETRY_MS) return;
    lastAttempt = now();
    persist();
  }
  // Forward only: a clock that steps back across midnight must not hand out a fresh day's budget, so a state
  // dated after the clock is kept (fail closed) until the clock catches up. Open reservations carry over.
  // A forward step of the wall clock alone does not start a new day: the day reckoned from boot plus monotonic
  // elapsed time must have moved on too. (Across a restart only the wall clock is known; see the README.)
  function roll() {
    const d = dayOf(now());
    if (d > state.day && dayOf(bootWall + (monotonic() - bootMono)) > state.day) { state = { ...fresh(), lastInputCostTinybar: state.lastInputCostTinybar, pending: state.pending }; persist(); }
    else if (d < state.day && !warnedAhead) {
      warnedAhead = true;
      log.error(`spend state is dated ${state.day}, after the clock (${d}): that day's recorded spend keeps counting against the cap until then. If the clock was wrong, stop Coach and remove ${stateFile}.`);
    }
  }
  // Reservations left by an instance that died mid-purchase: the transfer may have been signed, so they count
  // as spent today ("unknown"), never as nothing.
  function recoverPending() {
    if (!state.pending.length) return;
    roll();
    const left = state.pending;
    state.spentTinybar += left.reduce((x, p) => x + p.amount, 0);
    state.purchases = [...state.purchases, ...left.map((p) => ({ id: p.id, at: p.at, payTo: p.payTo, amount: p.amount, txId: null, status: "unknown", note: "in flight at restart" }))].slice(-RECENT);
    state.pending = [];
    log.error(`spend state: ${left.length} purchase(s) were in flight at restart; counted as spent`);
  }

  // The lock file holds { token, host, pid, seq }; a heartbeat bumps seq.
  function readLock() { try { return JSON.parse(readFileSync(lockFile, "utf8")); } catch { return null; } }
  // Function declarations, not const arrows: the constructor calls acquireLock() above, before this point.
  function owns() { return !lockFile || readLock()?.token === lockToken; }
  function live(held) {
    if (typeof held?.token !== "string") return false; // empty or garbage: no one holds it
    if (held.host === me.host && Number.isSafeInteger(held.pid)) {
      // An earlier run with our pid (a restarted container's pid 1) is dead; otherwise ask the OS.
      return held.pid !== me.pid && me.alive(held.pid);
    }
    const key = `${held.token}#${held.seq}`;
    if (seen.key !== key) { seen = { key, since: monotonic() }; return true; }
    return monotonic() - seen.since < LOCK_STALE_MS;
  }
  function writeLock() {
    writeFileSync(`${lockFile}.${me.id}.tmp`, JSON.stringify({ token: lockToken, host: me.host, pid: me.pid, seq: ++beatSeq }));
    renameSync(`${lockFile}.${me.id}.tmp`, lockFile);
    lastBeat = monotonic();
  }
  // Taking the lock from no one (or a dead holder) means another instance may have spent: adopt the state on disk.
  function adopt() { state = load(); recoverPending(); persist(); }
  function acquireLock() {
    const was = lockHeld;
    lockHeld = false;
    try {
      mkdirSync(dirname(lockFile), { recursive: true });
      let created = false;
      try {
        writeFileSync(lockFile, JSON.stringify({ token: lockToken, host: me.host, pid: me.pid, seq: ++beatSeq }), { flag: "wx" });
        created = true; lastBeat = monotonic();
      } catch (e) { if (e.code !== "EEXIST") throw e; }
      if (!created) {
        if (live(readLock())) { // never our own here: acquireLock runs only when the file does not hold our token
          if (was) log.error("spend state lock taken by another instance: buying stops");
          lockProblem = "another instance holds the spend state";
          return false;
        }
        writeLock();
      }
      if (!owns()) { lockProblem = "another instance holds the spend state"; return false; } // read back: a simultaneous rival wins or loses here
    } catch (e) {
      if (lockProblem !== "spend state lock cannot be written") log.error(`spend state lock unavailable: ${e.message}`);
      lockProblem = "spend state lock cannot be written";
      return false;
    }
    lockHeld = true;
    lockProblem = null;
    adopt();
    return true;
  }
  // Still ours, and refreshed? Read on every purchase and status check; also run by the heartbeat timer.
  function checkLock() {
    if (!lockFile) return true;
    if (!owns()) return acquireLock();
    if (monotonic() - lastBeat >= LOCK_BEAT_MS) { try { writeLock(); } catch { lockProblem = "spend state lock cannot be written"; return false; } }
    return true;
  }
  function release() {
    if (beatTimer) clearInterval(beatTimer);
    if (lockFile && owns()) { try { unlinkSync(lockFile); } catch { /* already gone */ } }
    lockHeld = false;
  }
  const recentlySettled = () => {
    const cutoff = now() - BALANCE_LAG_MS;
    while (settledRecently.length && settledRecently[0].at < cutoff) settledRecently.shift();
    return settledRecently.reduce((s, x) => s + x.amount, 0);
  };
  const amountOf = (r) => (/^\d{1,15}$/.test(String(r?.amount)) ? Number(r.amount) : NaN);
  // The fee payer must be a plain canonical account id that is not Coach. The signer parses it with
  // AccountId.fromString, which also reads "0.0.0123", "0.0.123-abcde" (checksum) and aliases as account 123, so a
  // raw string comparison would let any of those spellings name Coach. Anything not canonical fails closed.
  const feePayerOk = (r) => {
    const fp = r.extra?.feePayer;
    return typeof fp === "string" && /^0\.0\.[1-9]\d{0,14}$/.test(fp) && fp !== selfAccount;
  };

  // The x402 PaymentPolicy: which of a seller's offers Coach may even consider. The facilitator must pay the
  // network fee: an offer naming Coach itself as fee payer would charge Coach outside every cap.
  function select(requirements) {
    return (requirements ?? []).filter((r) => r.scheme === "exact" && r.network === network && r.asset === HBAR_ASSET &&
      allowed.has(r.payTo) && feePayerOk(r) &&
      amountOf(r) > 0 && amountOf(r) <= maxPerCallTinybar);
  }

  function mode(balanceTinybar) {
    const owned = checkLock(); // first: taking the lock re-reads the state another instance left
    roll();
    if (paused) return { mode: "shutdown", reason: "paused by the operator" };
    if (!Number.isFinite(balanceTinybar)) return { mode: "frugal", reason: "balance unknown" };
    if (balanceTinybar < shutdownFloorTinybar) return { mode: "shutdown", reason: "balance below the hard floor" };
    retrySave(); // once the disk is writable again, buying resumes by itself
    if (unsaved) return { mode: "frugal", reason: "spend state cannot be saved" };
    if (!owned) return { mode: "frugal", reason: lockProblem ?? "another instance holds the spend state" };
    if (balanceTinybar - inFlight - recentlySettled() < reserveFloorTinybar + maxPerCallTinybar) return { mode: "frugal", reason: "balance near the reserve floor" };
    if (state.spentTinybar + inFlight + maxPerCallTinybar > dailyCapTinybar) return { mode: "frugal", reason: "daily spend cap reached" };
    return { mode: "active" };
  }

  // Reserve the spend, or say why not. The ticket MUST be settled exactly once.
  function authorise({ payTo, amount, balanceTinybar, revenueTinybar }) {
    const no = (reason) => ({ ok: false, reason });
    if (paused) return no("paused");
    if (!checkLock()) return no(lockProblem === "spend state lock cannot be written" ? "lock_unavailable" : "locked_by_another_instance"); // first: every check below sees the current state
    roll();
    if (!allowed.has(payTo)) return no("seller_not_allowed");
    if (!(Number.isSafeInteger(amount) && amount > 0)) return no("bad_amount");
    if (amount > maxPerCallTinybar) return no("over_per_call_cap");
    if (!(Number.isSafeInteger(revenueTinybar) && amount + overheadTinybar <= revenueTinybar)) return no("unprofitable");
    if (state.spentTinybar + inFlight + amount > dailyCapTinybar) return no("daily_cap");
    if (!Number.isFinite(balanceTinybar)) return no("balance_unknown");
    if (balanceTinybar - inFlight - recentlySettled() - amount < reserveFloorTinybar) return no("reserve_floor");
    // Write ahead: the reservation is on disk before anything is signed, so a crash mid-purchase is counted
    // at the next boot (recoverPending). No saved reservation, no purchase.
    const id = `${me.id}-${++nextTicket}`; // unique across instances: settle() matches recovered reservations by id
    state.pending = [...state.pending, { id, amount, payTo, at: new Date(now()).toISOString() }];
    // Re-check the lock AFTER the write: if another instance took it between our check and the rename, our
    // reservation may not survive its next write, so nothing is signed.
    if (!persist() || !owns()) { state.pending = state.pending.filter((p) => p.id !== id); return no(unsaved ? "state_not_persisted" : "locked_by_another_instance"); }
    inFlight += amount;
    let open = true;
    return {
      ok: true,
      // status: "paid" (settled), "not_paid" (Coach never signed anything), "unknown" (signed, outcome unproven: counted).
      // Once the transfer is signed, only "paid" or "unknown" are honest: a seller or facilitator holding the signed
      // bytes can still submit them, whatever it reports.
      settle({ status, txId = null }) {
        if (!open) return;
        open = false;
        inFlight -= amount;
        roll();
        state.pending = state.pending.filter((p) => p.id !== id);
        if (status === "not_paid") { persist(); return; } // if this write fails, the reservation still counts at restart
        if (state.purchases.some((p) => p.id === id)) { settledRecently.push({ at: now(), amount }); persist(); return; } // already counted by another holder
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
    return { day: state.day, spentTinybar: state.spentTinybar, dailyCapTinybar, inFlightTinybar: inFlight, lockHeld: lockHeld && owns(),
      lastInputCostTinybar: state.lastInputCostTinybar, recentPurchases: state.purchases.slice(-5) };
  };

  return { select, authorise, mode, observeQuote, status, release, maxPerCallTinybar, lastInputCost: () => state.lastInputCostTinybar };
}

// Price a call so that buying its input still leaves a margin: (input + overhead) × (1 + margin), clamped to
// [floor, max]. With no observed input cost yet, the floor price applies.
export function adaptivePrice({ floorTinybar, maxTinybar, inputCostTinybar, overheadTinybar, marginBps }) {
  if (!Number.isSafeInteger(inputCostTinybar) || inputCostTinybar <= 0) return floorTinybar;
  const target = Math.ceil(((inputCostTinybar + overheadTinybar) * (10_000 + marginBps)) / 10_000);
  return Math.min(maxTinybar, Math.max(floorTinybar, target));
}
