// Coach spending its own money: every cap in spend-policy.mjs, and the buyer driven through the real x402
// client library against a stub seller (only the Hedera signing scheme is faked).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodePaymentRequiredHeader, encodePaymentResponseHeader, decodePaymentSignatureHeader } from "@x402/core/http";
import { createInputBuyer } from "../src/inputs.mjs";
import { adaptivePrice, createSpendPolicy } from "../src/spend-policy.mjs";
import { createRequire } from "node:module";
import { chmodSync } from "node:fs";
import { dirname } from "node:path";
import { quietLog, tmpFile } from "./helpers.mjs";

const require = createRequire(import.meta.url);

const NET = "hedera:testnet";
const SELLER = "0.0.11716689";
const DAY_MS = 86_400_000;
const T0 = Date.UTC(2026, 11, 7, 12);
const HBAR = 100_000_000;

// Each policy is a separate simulated process: its own pid (alive until crash()), id, wall clock and monotonic
// clock. tick() moves both clocks; jump() steps only the wall clock, as NTP or an operator would.
const alivePids = new Set();
let nextPid = 40_000;
function policy(over = {}) {
  let t = over.at ?? T0;
  let mono = 0;
  const pid = ++nextPid;
  alivePids.add(pid);
  const id = over.id ?? `i${pid}`;
  const p = createSpendPolicy({
    network: NET, allowedPayTo: [SELLER], maxPerCallTinybar: 7_000_000, dailyCapTinybar: 20_000_000,
    reserveFloorTinybar: 1 * HBAR, shutdownFloorTinybar: HBAR / 2, overheadTinybar: 500_000,
    stateFile: tmpFile("spend.json"), now: () => t, log: quietLog, monotonic: () => mono,
    instance: { host: over.host ?? "test-host", pid, id, alive: (x) => alivePids.has(x) }, ...over,
  });
  p.tick = (ms) => { t += ms; mono += ms; };
  p.jump = (ms) => { t += ms; };
  p.crash = () => { alivePids.delete(pid); }; // the process is gone; its lock file stays behind
  return p;
}

const ask = (p, over = {}) => p.authorise({ payTo: SELLER, amount: 6_000_000, balanceTinybar: 5 * HBAR, revenueTinybar: 10_000_000, ...over });
const offer = (over = {}) => ({ scheme: "exact", network: NET, asset: "0.0.0", payTo: SELLER, amount: "6160041", maxTimeoutSeconds: 300, extra: { feePayer: "0.0.7162784" }, ...over });

describe("spend policy: what Coach may buy", () => {
  it("considers only exact HBAR offers on testnet, to allow-listed sellers, under the per-call cap", () => {
    const p = policy();
    const offers = [offer(), offer({ network: "hedera:mainnet" }), offer({ asset: "0.0.429274" }), offer({ payTo: "0.0.666" }),
      offer({ amount: "7000001" }), offer({ amount: "0" }), offer({ amount: "1e6" }), offer({ scheme: "upto" })];
    assert.deepEqual(p.select(offers), [offers[0]]);
  });
  it("refuses unknown sellers, bad amounts, over-cap amounts and purchases that would cost more than the call earned", () => {
    const p = policy();
    assert.equal(ask(p, { payTo: "0.0.666" }).reason, "seller_not_allowed");
    for (const amount of [0, -1, 1.5, NaN]) assert.equal(ask(p, { amount }).reason, "bad_amount");
    assert.equal(ask(p, { amount: 7_000_001 }).reason, "over_per_call_cap");
    assert.equal(ask(p, { revenueTinybar: 6_499_999 }).reason, "unprofitable", "input + ledger overhead must fit in the revenue");
    assert.equal(ask(p, { revenueTinybar: undefined }).reason, "unprofitable");
    assert.equal(ask(p, { revenueTinybar: 6_500_000 }).ok, true);
  });
});

describe("spend policy: caps", () => {
  it("enforces the daily cap across concurrent purchases, and resets it the next UTC day", () => {
    const p = policy();
    const a = ask(p), b = ask(p), c = ask(p);            // 3 × 6M in flight = 18M ≤ 20M
    assert.ok(a.ok && b.ok && c.ok);
    assert.equal(ask(p).reason, "daily_cap", "in-flight spend counts against the cap");
    a.settle({ status: "not_paid" });                      // never submitted: released
    assert.equal(ask(p).ok, true);
    p.tick(DAY_MS);
    b.settle({ status: "paid", txId: "0.0.1-1-1" }); c.settle({ status: "unknown" });
    assert.equal(p.status().spentTinybar, 12_000_000, "settled on the new day, counted on the new day");
  });
  it("counts a purchase with an unknown outcome as spent, and settles each ticket once", () => {
    const p = policy();
    const t = ask(p);
    t.settle({ status: "unknown" });
    t.settle({ status: "unknown" });
    t.settle({ status: "not_paid" });
    assert.equal(p.status().spentTinybar, 6_000_000);
    assert.equal(p.status().inFlightTinybar, 0);
  });
  it("fails closed on a state file that exists but cannot be trusted: today counts as fully spent", () => {
    const { writeFileSync } = require("node:fs");
    // Each case breaks exactly one field of an otherwise valid file, so each check is tested on its own.
    const valid = { day: "2026-12-07", spentTinybar: 0, purchases: [], lastInputCostTinybar: null };
    const stateFileOk = tmpFile("spend.json");
    writeFileSync(stateFileOk, JSON.stringify(valid));
    assert.equal(policy({ stateFile: stateFileOk }).status().spentTinybar, 0, "the valid baseline loads");
    for (const bad of ["{trunc", JSON.stringify({ ...valid, spentTinybar: -1e9 }), JSON.stringify({ ...valid, purchases: null }),
      JSON.stringify({ ...valid, day: undefined }), JSON.stringify({ ...valid, lastInputCostTinybar: -5 })]) {
      const stateFile = tmpFile("spend.json");
      writeFileSync(stateFile, bad);
      const p = policy({ stateFile });
      assert.equal(p.status().spentTinybar, 20_000_000, bad);
      assert.equal(ask(p).reason, "daily_cap", bad);
      assert.doesNotThrow(() => p.status());
    }
    assert.equal(policy({ stateFile: tmpFile("absent.json") }).status().spentTinybar, 0, "a missing file is a fresh day");
  });
  it("persists the day's spend, so a restart does not reset the cap", () => {
    const stateFile = tmpFile("spend.json");
    const a = policy({ stateFile });
    ask(a).settle({ status: "paid" });
    a.release();
    const b = policy({ stateFile });
    assert.equal(b.status().spentTinybar, 6_000_000);
    b.release();
    assert.equal(policy({ stateFile, at: T0 + DAY_MS }).status().spentTinybar, 0);
  });
  it("stops buying when the state cannot be saved (a restart would forget the spend), and resumes once it can", () => {
    const stateFile = tmpFile("spend.json");
    const dir = dirname(stateFile);
    const p = policy({ stateFile });
    const ticket = ask(p);
    chmodSync(dir, 0o555); // the rename into place now fails
    try {
      assert.equal(ask(p).reason, "state_not_persisted", "write-ahead: no saved reservation, no purchase");
      ticket.settle({ status: "paid" });
      assert.equal(ask(p).reason, "state_not_persisted");
      assert.equal(p.mode(5 * HBAR).reason, "spend state cannot be saved");
      assert.equal(p.mode(HBAR / 4).mode, "shutdown", "below the hard floor, shutdown still wins");
    } finally { chmodSync(dir, 0o755); }
    // Production path: while frugal nothing else writes, so mode() itself retries the save and recovers,
    // at most every 5 s.
    assert.equal(p.mode(5 * HBAR).reason, "spend state cannot be saved", "throttled: no retry within 5 s");
    p.tick(5_000);
    assert.equal(p.mode(5 * HBAR).mode, "active");
    assert.equal(ask(p).ok, true);
  });
  it("a restart on a disk it cannot write does not buy", () => {
    const stateFile = tmpFile("spend.json");
    const dir = dirname(stateFile);
    const p = policy({ stateFile });
    ask(p).settle({ status: "paid" });
    p.crash();
    chmodSync(dir, 0o555);
    try { assert.equal(ask(policy({ stateFile })).ok, false); } finally { chmodSync(dir, 0o755); }
  });
  it("retries the save in authorise() too, and logs an outage once, not per request", () => {
    const stateFile = tmpFile("spend.json");
    const dir = dirname(stateFile);
    const errors = [];
    const p = policy({ stateFile, log: { ...quietLog, error: (m) => errors.push(m) } });
    const ticket = ask(p);
    chmodSync(dir, 0o555);
    try {
      ticket.settle({ status: "paid" });
      for (let i = 0; i < 50; i++) { p.tick(5_000); p.mode(5 * HBAR); }
      assert.equal(errors.filter((m) => m.includes("not persisted")).length, 1);
    } finally { chmodSync(dir, 0o755); }
    p.tick(5_000);
    assert.equal(ask(p).ok, true, "authorise() alone recovers");
  });
  it("keeps the fail-closed state across restarts even when the boot write fails after a corrupt read", () => {
    const { writeFileSync, mkdirSync, readFileSync, readdirSync, rmdirSync } = require("node:fs");
    const stateFile = tmpFile("spend.json");
    writeFileSync(stateFile, "{trunc");
    mkdirSync(`${stateFile}.a.tmp`); // the write of the replacement now fails (EISDIR)
    mkdirSync(`${stateFile}.b.tmp`);
    const first = policy({ stateFile, id: "a" });
    assert.equal(first.status().spentTinybar, 20_000_000);
    assert.equal(readFileSync(stateFile, "utf8"), "{trunc", "the untrusted file stays until it is atomically replaced");
    first.crash();
    const second = policy({ stateFile, id: "b", at: T0 + 1_000 }); // must not see a missing file, i.e. a fresh day
    assert.equal(second.status().spentTinybar, 20_000_000);
    assert.equal(readdirSync(dirname(stateFile)).filter((f) => f.startsWith("spend.json.corrupt-")).length, 1, "a crash loop keeps one copy, not one per boot");
    rmdirSync(`${stateFile}.b.tmp`);
    second.tick(5_000);
    assert.equal(ask(second).reason, "daily_cap", "after the disk recovers, still fully spent");
  });
  it("write-ahead: purchases in flight when the process dies count as spent at the next boot", () => {
    const stateFile = tmpFile("spend.json");
    const p = policy({ stateFile });
    ask(p); ask(p); ask(p).settle({ status: "not_paid" }); // two signed and never settled; one provably unpaid
    p.crash();
    const next = policy({ stateFile }); // same host, dead pid: taken over at once
    assert.equal(next.status().spentTinybar, 12_000_000);
    assert.equal(next.status().recentPurchases.filter((x) => x.note === "in flight at restart").length, 2);
    assert.equal(ask(next).ok, true);
    assert.equal(ask(next).reason, "daily_cap");
  });
  it("a reservation open across midnight still counts if the process then dies", () => {
    const stateFile = tmpFile("spend.json");
    const midnight = Date.UTC(2026, 11, 8);
    const p = policy({ stateFile, at: midnight - 10_000 });
    ask(p);           // signed at 23:59:50, never settled
    p.tick(20_000);
    p.mode(5 * HBAR); // the day rolls while it is in flight
    p.crash();
    assert.equal(policy({ stateFile, at: midnight + 200_000 }).status().spentTinybar, 6_000_000);
  });
  it("a clock that steps back across midnight gets no fresh budget, before or after a restart", () => {
    const stateFile = tmpFile("spend.json");
    const midnight = Date.UTC(2026, 11, 8);
    const p = policy({ stateFile, at: midnight + 30_000 });
    for (let i = 0; i < 3; i++) ask(p).settle({ status: "paid" });
    p.jump(-60_000); // 23:59:30 the day before
    assert.equal(ask(p).reason, "daily_cap");
    p.release();
    const behind = policy({ stateFile, at: midnight - 30_000 });
    assert.equal(ask(behind).reason, "daily_cap", "restart while the clock is behind");
    behind.release();
    assert.equal(ask(policy({ stateFile, at: midnight + 60_000 })).reason, "daily_cap", "restart once it catches up");
  });
  it("a wall clock jumping forward a day does not open a new day's budget in a running process", () => {
    const stateFile = tmpFile("spend.json");
    const p = policy({ stateFile });
    for (let i = 0; i < 3; i++) ask(p).settle({ status: "paid" });
    p.jump(DAY_MS);
    assert.equal(ask(p).reason, "daily_cap");
    p.tick(DAY_MS); // a real day later the day does roll
    assert.equal(ask(p).ok, true);
    // Both clocks must agree: wall stepped back two days, then a real day passes (monotonic says "next day").
    const q = policy({ stateFile: tmpFile("spend.json") });
    for (let i = 0; i < 3; i++) ask(q).settle({ status: "paid" });
    q.jump(-2 * DAY_MS);
    q.tick(DAY_MS);
    assert.equal(ask(q).reason, "daily_cap");
  });
  it("one instance per state file: a second one does not buy while the first lives", () => {
    const stateFile = tmpFile("spend.json");
    const a = policy({ stateFile });
    const b = policy({ stateFile });
    assert.equal(ask(a).ok, true);
    assert.equal(ask(b).reason, "locked_by_another_instance");
    assert.equal(b.mode(5 * HBAR).reason, "another instance holds the spend state");
    b.tick(3_600_000);
    assert.equal(ask(b).reason, "locked_by_another_instance", "a live holder on this host is never stale, however idle");
    a.release();
    assert.equal(ask(b).ok, true);
    assert.equal(ask(a).reason, "locked_by_another_instance", "a released lock is not reclaimed while b lives");
    b.crash();
    const c = policy({ stateFile });
    assert.equal(ask(c).ok, true, "a dead holder's lock is taken over at once");
  });
  it("across hosts, clock skew never makes a live holder look stale; a silent one is taken over", () => {
    const stateFile = tmpFile("spend.json");
    const a = policy({ stateFile, host: "host-a" });
    const b = policy({ stateFile, host: "host-b", at: T0 + 121_000 }); // b's wall clock is 121 s ahead
    const c = policy({ stateFile, host: "host-c", at: T0 - 121_000 }); // c's is 121 s behind
    for (const other of [b, c]) assert.equal(ask(other).reason, "locked_by_another_instance");
    for (let i = 0; i < 10; i++) {
      a.tick(30_000); a.mode(5 * HBAR); // a heartbeats
      b.tick(30_000); c.tick(30_000);
      assert.equal(ask(b).reason, "locked_by_another_instance");
      assert.equal(ask(c).reason, "locked_by_another_instance");
    }
    // a goes silent (dead, or partitioned): after 120 s of b's own monotonic time without a heartbeat, b takes over
    b.tick(119_000);
    assert.equal(ask(b).reason, "locked_by_another_instance");
    b.tick(1_000);
    assert.equal(ask(b).ok, true);
  });
  it("an instance that takes the lock later buys against the state on disk, not the one it booted with", () => {
    for (const handOver of ["release", "crash", "silent host"]) {
      const stateFile = tmpFile("spend.json");
      const a = policy({ stateFile, host: handOver === "silent host" ? "host-a" : "test-host" });
      const b = policy({ stateFile }); // boots while a holds the lock: its view of the day is stale
      ask(b); // b observes a's lock now
      for (let i = 0; i < 3; i++) ask(a).settle({ status: "paid" });
      if (handOver === "release") a.release(); else if (handOver === "crash") a.crash(); else b.tick(120_000);
      assert.equal(ask(b).reason, "daily_cap", handOver);
      assert.equal(b.status().spentTinybar, 18_000_000, handOver);
    }
  });
  it("an instance without the lock never writes the state file", () => {
    const { readFileSync } = require("node:fs");
    const stateFile = tmpFile("spend.json");
    const midnight = Date.UTC(2026, 11, 8);
    const a = policy({ stateFile, at: midnight - 20_000 });
    ask(a); // signed at 23:59:40, reservation on disk
    const before = readFileSync(stateFile, "utf8");
    const b = policy({ stateFile, at: midnight + 5_000 });
    b.status(); b.mode(5 * HBAR); // b rolls its own view past midnight
    assert.equal(readFileSync(stateFile, "utf8"), before, "b neither boot-wrote nor rolled the file");
    a.crash(); // the next instance still counts a's reservation
    assert.equal(policy({ stateFile, at: midnight + 200_000 }).status().spentTinybar, 6_000_000);
  });
  it("release() removes only its own lock", () => {
    const stateFile = tmpFile("spend.json");
    const a = policy({ stateFile });
    a.crash();
    const b = policy({ stateFile }); // a's pid is dead: b takes over
    assert.equal(ask(b).ok, true);
    a.release(); // a's late shutdown hook runs
    assert.equal(ask(policy({ stateFile })).reason, "locked_by_another_instance", "b's lock is still there");
  });
  it("an earlier run with this process's own pid (a restarted container) does not hold the lock", () => {
    const { writeFileSync } = require("node:fs");
    const stateFile = tmpFile("spend.json");
    writeFileSync(`${stateFile}.lock`, JSON.stringify({ token: "old", host: "test-host", pid: nextPid + 1, seq: 9 }));
    assert.equal(ask(policy({ stateFile })).ok, true);
  });
  it("treats a holder it may not signal (EPERM) as alive, and only ESRCH as dead", () => {
    const { writeFileSync } = require("node:fs");
    const stateFile = tmpFile("spend.json");
    writeFileSync(`${stateFile}.lock`, JSON.stringify({ token: "root-owned", host: require("node:os").hostname(), pid: 1, seq: 1 }));
    // Default liveness (real process.kill): pid 1 exists but belongs to root, so signalling it gives EPERM.
    const p = createSpendPolicy({ network: NET, allowedPayTo: [SELLER], maxPerCallTinybar: 7_000_000, dailyCapTinybar: 20_000_000,
      reserveFloorTinybar: HBAR, shutdownFloorTinybar: HBAR / 2, stateFile, now: () => T0, log: quietLog });
    assert.equal(ask(p).reason, "locked_by_another_instance");
    p.release();
  });
  it("ticket ids are unique per instance, so a recovered reservation never hides another instance's purchase", () => {
    const stateFile = tmpFile("spend.json");
    const a = policy({ stateFile, host: "host-a" });
    ask(a); // a's ticket 1, left open
    const b = policy({ stateFile });
    ask(b); b.tick(120_000); b.mode(5 * HBAR); // b takes over and recovers a's ticket 1
    const own = ask(b); // b's own ticket 1
    own.settle({ status: "paid" });
    assert.equal(b.status().spentTinybar, 12_000_000);
  });
  it("an empty or garbage lock file is taken over at once", () => {
    const { writeFileSync } = require("node:fs");
    for (const junk of ["", "{", JSON.stringify({ at: 5 })]) {
      const stateFile = tmpFile("spend.json");
      writeFileSync(`${stateFile}.lock`, junk);
      assert.equal(ask(policy({ stateFile })).ok, true, junk);
    }
  });
  it("closes the window between the lock check and the write: nothing is signed if the lock moved", () => {
    const { writeFileSync } = require("node:fs");
    const stateFile = tmpFile("spend.json");
    const a = policy({ stateFile, id: "a" });
    // Simulate a rival taking the lock exactly while a writes its reservation: hijack a's temp file name.
    const fs = require("node:fs");
    const { syncBuiltinESMExports } = require("node:module");
    const real = fs.renameSync;
    let once = true;
    fs.renameSync = (from, to) => {
      real(from, to);
      if (once && to === stateFile) { once = false; writeFileSync(`${stateFile}.lock`, JSON.stringify({ token: "rival", host: "elsewhere", pid: 1, seq: 1 })); }
    };
    syncBuiltinESMExports();
    try { assert.equal(ask(a).reason, "locked_by_another_instance"); } finally { fs.renameSync = real; syncBuiltinESMExports(); }
    assert.equal(once, false, "the hijack ran");
  });
  it("says loudly when the state is dated after the clock", () => {
    const { writeFileSync } = require("node:fs");
    const stateFile = tmpFile("spend.json");
    writeFileSync(stateFile, JSON.stringify({ day: "2027-12-07", spentTinybar: 20_000_000, purchases: [], lastInputCostTinybar: null, pending: [] }));
    const errors = [];
    const p = policy({ stateFile, log: { ...quietLog, error: (m) => errors.push(m) } });
    p.mode(5 * HBAR); p.mode(5 * HBAR);
    assert.equal(errors.filter((m) => m.includes("after the clock")).length, 1);
    assert.equal(ask(p).reason, "daily_cap");
  });
  it("rejects a state file whose reservations are malformed", () => {
    const { writeFileSync } = require("node:fs");
    const ok = { id: "1-1", amount: 6_000_000, payTo: SELLER, at: "2026-12-07T12:00:00.000Z" };
    const valid = { day: "2026-12-07", spentTinybar: 0, purchases: [], lastInputCostTinybar: null };
    for (const bad of [{ ...ok, amount: -5 }, { ...ok, amount: 0 }, { ...ok, id: {} }, { ...ok, payTo: [SELLER] }, { ...ok, at: {} }]) {
      const stateFile = tmpFile("spend.json");
      writeFileSync(stateFile, JSON.stringify({ ...valid, pending: [bad] }));
      assert.equal(policy({ stateFile }).status().spentTinybar, 20_000_000, JSON.stringify(bad));
    }
    const stateFile = tmpFile("spend.json");
    writeFileSync(stateFile, JSON.stringify({ ...valid, pending: [ok] }));
    assert.equal(policy({ stateFile }).status().spentTinybar, 6_000_000, "a well-formed reservation counts");
  });
  it("a refused write-ahead leaves no reservation behind", () => {
    const stateFile = tmpFile("spend.json");
    const dir = dirname(stateFile);
    const p = policy({ stateFile });
    chmodSync(dir, 0o555);
    try { assert.equal(ask(p).reason, "state_not_persisted"); } finally { chmodSync(dir, 0o755); }
    p.tick(5_000);
    assert.equal(p.mode(5 * HBAR).mode, "active");
    p.release();
    assert.equal(policy({ stateFile }).status().spentTinybar, 0);
  });
  it("does not count a purchase twice when another holder already recovered its reservation", () => {
    const stateFile = tmpFile("spend.json");
    const a = policy({ stateFile, host: "host-a" });
    const t = ask(a);
    const b = policy({ stateFile });
    ask(b); b.tick(120_000); b.mode(5 * HBAR); // a went silent; b takes over and counts a's reservation as spent
    assert.equal(b.status().spentTinybar, 6_000_000);
    b.release();
    a.mode(5 * HBAR);             // a wakes, re-acquires and adopts b's record while its ticket is still open
    t.settle({ status: "paid" }); // ... then settles it: already counted, not added again
    assert.equal(a.status().spentTinybar, 6_000_000);
  });
  it("stops buying when it cannot refresh its lock (others would soon take it over)", () => {
    const stateFile = tmpFile("spend.json");
    const dir = dirname(stateFile);
    const p = policy({ stateFile });
    chmodSync(dir, 0o555);
    try { p.tick(30_000); assert.equal(p.mode(5 * HBAR).reason, "spend state lock cannot be written"); } finally { chmodSync(dir, 0o755); }
  });
  it("reports at boot that the state cannot be saved, before any purchase is tried", () => {
    const { mkdirSync } = require("node:fs");
    const stateFile = tmpFile("spend.json");
    mkdirSync(`${stateFile}.x.tmp`); // the lock can be written, the state cannot
    assert.equal(policy({ stateFile, id: "x" }).mode(5 * HBAR).reason, "spend state cannot be saved");
  });
  it("creates the state directory on a first boot", () => {
    const stateFile = `${tmpFile("unused")}-dir/nested/spend.json`;
    assert.equal(ask(policy({ stateFile })).ok, true);
  });
  it("counts a crashed reservation on today, even when the restart is the first call after midnight", () => {
    const stateFile = tmpFile("spend.json");
    const midnight = Date.UTC(2026, 11, 8);
    const p = policy({ stateFile, at: midnight - 10_000 });
    ask(p); // signed at 23:59:50; the process dies before midnight
    p.crash();
    const next = policy({ stateFile, at: midnight + 200_000 });
    next.mode(5 * HBAR);
    assert.equal(next.status().spentTinybar, 6_000_000);
  });
  it("does not stall save retries when the clock steps back", () => {
    const stateFile = tmpFile("spend.json");
    const dir = dirname(stateFile);
    const p = policy({ stateFile });
    const ticket = ask(p);
    chmodSync(dir, 0o555);
    try { ticket.settle({ status: "paid" }); p.tick(5_000); p.mode(5 * HBAR); } finally { chmodSync(dir, 0o755); }
    p.jump(-3_600_000); // NTP steps the clock back an hour
    assert.equal(p.mode(5 * HBAR).mode, "active");
  });
  it("mode() turns frugal when in-flight or just-settled spend would take the balance under the floor", () => {
    const p = policy();
    const bal = HBAR + 12_000_000; // floor + 12M; frugal below floor + 7M (one more max purchase)
    assert.equal(p.mode(bal).mode, "active");
    const t = ask(p, { balanceTinybar: bal });
    assert.equal(p.mode(bal).reason, "balance near the reserve floor", "6M in flight");
    t.settle({ status: "paid" });
    assert.equal(p.mode(bal).reason, "balance near the reserve floor", "6M just settled, not yet in the mirror balance");
    p.tick(60_001);
    assert.equal(p.mode(bal).mode, "active");
  });
  it("keeps a copy of an untrusted state file before replacing it", () => {
    const { writeFileSync, readdirSync } = require("node:fs");
    const stateFile = tmpFile("spend.json");
    writeFileSync(stateFile, "{trunc");
    policy({ stateFile });
    const kept = readdirSync(dirname(stateFile)).filter((f) => f.startsWith("spend.json.corrupt-"));
    assert.equal(kept.length, 1);
    assert.equal(require("node:fs").readFileSync(`${dirname(stateFile)}/${kept[0]}`, "utf8"), "{trunc");
  });
  it("keeps the reserve floor, counting in-flight and just-settled spend the mirror balance does not show yet", () => {
    const p = policy();
    const bal = HBAR + 11_000_000;                             // floor + 11M
    const first = ask(p, { balanceTinybar: bal });
    assert.equal(first.ok, true);
    assert.equal(ask(p, { balanceTinybar: bal }).reason, "reserve_floor", "6M in flight + 6M more > 11M above the floor");
    first.settle({ status: "paid" });
    assert.equal(ask(p, { balanceTinybar: bal }).reason, "reserve_floor", "settled 1 s ago; the mirror balance may still be stale");
    p.tick(61_000);
    assert.equal(ask(p, { balanceTinybar: bal }).ok, true, "a minute later the mirror balance is trusted as it stands");
    assert.equal(ask(p, { balanceTinybar: NaN }).reason, "balance_unknown");
  });
});

describe("spend policy: modes (graceful degradation and shutdown)", () => {
  it("active → frugal near the floor or at the daily cap → shutdown below the hard floor or when paused", () => {
    const p = policy();
    assert.equal(p.mode(5 * HBAR).mode, "active");
    assert.equal(p.mode(HBAR + 6_999_999).mode, "frugal");
    assert.equal(p.mode(NaN).mode, "frugal");
    assert.equal(p.mode(HBAR / 2 - 1).mode, "shutdown");
    for (let i = 0; i < 3; i++) ask(p).settle({ status: "paid" });
    assert.deepEqual(p.mode(5 * HBAR), { mode: "frugal", reason: "daily spend cap reached" });
    assert.equal(policy({ paused: true }).mode(5 * HBAR).mode, "shutdown");
    assert.equal(ask(policy({ paused: true })).reason, "paused");
  });
});

describe("adaptive price", () => {
  const base = { floorTinybar: 10_000_000, maxTinybar: 50_000_000, overheadTinybar: 500_000, marginBps: 5_000 };
  it("is the floor until an input cost is known, then (input + overhead) × (1 + margin), clamped", () => {
    assert.equal(adaptivePrice({ ...base, inputCostTinybar: null }), 10_000_000);
    assert.equal(adaptivePrice({ ...base, inputCostTinybar: 6_160_041 }), 10_000_000);       // 9.99M < floor
    assert.equal(adaptivePrice({ ...base, inputCostTinybar: 9_000_000 }), 14_250_000);       // HBAR fell: price follows
    assert.equal(adaptivePrice({ ...base, inputCostTinybar: 90_000_000 }), 50_000_000);      // capped; the policy then refuses to buy at a loss
  });
});

// A stub x402 seller: 402 with terms, then 200 + PAYMENT-RESPONSE once a payment header arrives.
function stubSeller({ accepts = [offer()], settle = { success: true, transaction: "0.0.7162784@1796700000.000000001", network: NET }, status = 200, body } = {}) {
  const seen = [];
  const fetchImpl = async (input, init) => {
    const req = new Request(input, init);
    const sig = req.headers.get("payment-signature");
    seen.push(sig ? decodePaymentSignatureHeader(sig) : null);
    if (!sig) {
      return new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": encodePaymentRequiredHeader({ x402Version: 2, error: "Payment required", resource: { url: req.url, description: "chat", mimeType: "application/json" }, accepts }) } });
    }
    const headers = settle ? { "PAYMENT-RESPONSE": encodePaymentResponseHeader(settle) } : {};
    return new Response(JSON.stringify(body ?? { choices: [{ message: { content: "1. Raise prices 5%." } }] }), { status, headers });
  };
  fetchImpl.seen = seen;
  return fetchImpl;
}
const fakeScheme = { scheme: "exact", createPaymentPayload: async (x402Version, req) => ({ x402Version, payload: { transaction: `signed-transfer-to-${req.payTo}-${req.amount}` } }) };
const buyer = (p, seller, balance = async () => 5 * HBAR) =>
  createInputBuyer({ url: "https://seller.test/v1/chat/completions", model: "m", network: NET, scheme: fakeScheme, policy: p, balance, fetch: seller, log: quietLog });

describe("buyer: through the real x402 client", () => {
  it("pays an allowed offer once, returns the answer and records the settled transaction", async () => {
    const p = policy();
    const seller = stubSeller({ accepts: [offer({ network: "hedera:mainnet", amount: "1" }), offer()] });
    const r = await buyer(p, seller)("price my soap?", { revenueTinybar: 10_000_000 });
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.answer, "1. Raise prices 5%.");
    assert.equal(seller.seen.length, 2);
    assert.equal(seller.seen[1].accepted.network, NET, "the cheaper mainnet offer was never taken");
    assert.equal(p.status().spentTinybar, 6_160_041);
    assert.equal(p.status().recentPurchases[0].txId, "0.0.7162784@1796700000.000000001");
    assert.equal(p.lastInputCost(), 6_160_041);
  });
  it("signs nothing when the policy refuses (unprofitable, floor, unknown balance, no acceptable offer)", async () => {
    for (const [why, opts, bal, accepts] of [
      ["unprofitable", { revenueTinybar: 6_000_000 }],
      ["reserve_floor", { revenueTinybar: 10_000_000 }, async () => HBAR],
      ["balance_unknown", { revenueTinybar: 10_000_000 }, async () => { throw new Error("mirror down"); }],
      ["no acceptable offer", { revenueTinybar: 10_000_000 }, undefined, [offer({ payTo: "0.0.666" })]],
    ]) {
      const p = policy();
      const seller = stubSeller(accepts ? { accepts } : {});
      const r = await buyer(p, seller, bal)("q", opts);
      assert.equal(r.ok, false, why);
      if (why !== "no acceptable offer") assert.equal(r.reason, why);
      assert.equal(seller.seen.filter(Boolean).length, 0, `${why}: no payment header was ever sent`);
      assert.equal(p.status().spentTinybar + p.status().inFlightTinybar, 0, why);
    }
  });
  it("once it has signed, counts the purchase as spent unless settlement is proven: unreported or reported failed", async () => {
    const lost = policy();
    assert.equal((await buyer(lost, stubSeller({ settle: null, status: 500 }))("q", { revenueTinybar: 10_000_000 })).ok, false);
    assert.equal(lost.status().spentTinybar, 6_160_041);
    // review finding: a seller reporting success:false while submitting the signed transfer anyway used to be free
    const refused = policy();
    for (let i = 0; i < 4; i++) {
      await buyer(refused, stubSeller({ settle: { success: false, errorReason: "transaction_failed", transaction: "", network: NET }, status: 200 }))("q", { revenueTinybar: 10_000_000 });
    }
    assert.equal(refused.status().spentTinybar, 3 * 6_160_041, "the 4th purchase is refused by the daily cap");
    assert.equal(refused.status().inFlightTinybar, 0);
  });
  it("counts a signed purchase whose connection dropped before any answer", async () => {
    const p = policy();
    const seller = stubSeller();
    const dropping = async (input, init) => {
      const headers = input instanceof Request ? input.headers : new Headers(init?.headers); // reading headers must not consume the body
      if (headers.has("payment-signature")) throw new Error("ECONNRESET");
      return seller(input, init);
    };
    const r = await buyer(p, dropping)("q", { revenueTinybar: 10_000_000 });
    assert.equal(r.ok, false);
    assert.equal(p.status().spentTinybar, 6_160_041);
  });
  it("never accepts an offer that makes Coach the fee payer", () => {
    const p = policy({ selfAccount: "0.0.5005" });
    assert.deepEqual(p.select([offer({ extra: { feePayer: "0.0.5005" } }), offer()]).length, 1);
  });
  it("rejects every other spelling of Coach as fee payer, and a missing one (the signer parses them all as Coach)", () => {
    const p = policy({ selfAccount: "0.0.5005" });
    for (const feePayer of ["0.0.05005", "0.0.5005-abcde", "00.0.5005", " 0.0.5005", undefined, 5005, ["0.0.5005"], "0x000000000000000000000000000000000000138d"]) {
      assert.deepEqual(p.select([offer({ extra: { feePayer } })]), [], String(feePayer));
    }
    assert.deepEqual(p.select([offer({ extra: {} })]), []);
    assert.equal(p.select([offer({ extra: { feePayer: "0.0.7162784" } })]).length, 1);
  });
  it("reports a paid-but-empty answer as a failure, with the purchase attached", async () => {
    const p = policy();
    const r = await buyer(p, stubSeller({ body: { choices: [] } }))("q", { revenueTinybar: 10_000_000 });
    assert.deepEqual([r.ok, r.purchase.settled, r.purchase.tinybar, r.purchase.seller], [false, true, 6_160_041, SELLER]);
  });
});
