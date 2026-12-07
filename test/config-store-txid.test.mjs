// Config validation, the persisted replay store, and transaction-id canonicalisation.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.mjs";
import { createReplayStore } from "../src/replay-store.mjs";
import { normaliseTxId } from "../src/txid.mjs";
import { PAYEE, SECRET, quietLog, tmpFile } from "./helpers.mjs";

describe("config fails closed", () => {
  const base = { HEDERA_PAYEE_ACCOUNT: PAYEE, NONCE_SECRET: SECRET };
  const load = (env) => loadConfig({ ...base, ...env }, { warn() {} });

  it("has safe defaults", () => {
    const c = load({});
    assert.deepEqual([c.priceTinybar, c.nonceTtlS, c.maxPaymentAgeS, c.proofsPerMinute, c.trustProxy], [10_000_000, 600, 1800, 30, false]);
    assert.equal(c.mirrorUrl, "https://testnet.mirrornode.hedera.com");
    assert.ok(Object.isFrozen(c));
  });
  it("requires a real payee account", () => {
    assert.throws(() => load({ HEDERA_PAYEE_ACCOUNT: "" }), /HEDERA_PAYEE_ACCOUNT/);
    assert.throws(() => load({ HEDERA_PAYEE_ACCOUNT: "0.0.0" }), /HEDERA_PAYEE_ACCOUNT/);
    assert.throws(() => load({ HEDERA_PAYEE_ACCOUNT: "0.0.12; drop" }), /HEDERA_PAYEE_ACCOUNT/);
    assert.equal(load({ HEDERA_PAYEE_ACCOUNT: "0.0.05005" }).payee, "0.0.5005", "canonical, as the mirror prints it");
    assert.deepEqual(load({ TEAM_ACCOUNTS: "00.0.011768477" }).teamAccounts, ["0.0.11768477"]);
    for (const bad of ["1.0.5005", "0.1.11768477"]) assert.throws(() => load({ TEAM_ACCOUNTS: bad }), /not a shard 0, realm 0/, bad);
    for (const bad of ["0.0.98", "0.0.800", "0.0.1000"]) assert.throws(() => load({ TEAM_ACCOUNTS: bad }), /TEAM_ACCOUNTS has a system account/, bad);
    assert.throws(() => load({ HEDERA_PAYEE_ACCOUNT: "0.0.5005", TEAM_ACCOUNTS: "0.0.11768477,0.0.05005" }), /must not include Coach's own account/);
    for (const system of ["0.0.98", "0.0.800", "0.0.3", "0.0.0098"]) assert.throws(() => load({ HEDERA_PAYEE_ACCOUNT: system }), /system account/, system);
  });
  it("rejects a price or window that would not be a positive integer (NaN would accept any payment)", () => {
    for (const bad of ["abc", "0", "-5", "1e3", "1.5", "99999999999999999999"]) {
      assert.throws(() => load({ PRICE_TINYBARS: bad }), /PRICE_TINYBARS/, bad);
    }
    assert.throws(() => load({ NONCE_TTL_S: "forever" }), /NONCE_TTL_S/);
    assert.throws(() => load({ MAX_PAYMENT_AGE_S: "NaN" }), /MAX_PAYMENT_AGE_S/);
  });
  it("refuses the placeholder or a short NONCE_SECRET, and generates one (with a warning) when unset", () => {
    assert.throws(() => load({ NONCE_SECRET: "change-me" }), /placeholder/);
    assert.throws(() => load({ NONCE_SECRET: "short" }), /at least 16/);
    const warnings = [];
    const c = loadConfig({ HEDERA_PAYEE_ACCOUNT: PAYEE }, { warn: (m) => warnings.push(m) });
    assert.equal(c.nonceSecret.length, 64);
    assert.match(warnings[0], /NONCE_SECRET not set/);
  });
  it("validates team accounts and the mirror URL, and reports every problem at once", () => {
    assert.throws(() => load({ TEAM_ACCOUNTS: "0.0.1,nope" }), /TEAM_ACCOUNTS/);
    assert.throws(() => load({ HEDERA_MIRROR: "not a url" }), /HEDERA_MIRROR/);
    assert.throws(() => loadConfig({ PRICE_TINYBARS: "x" }), (e) => /HEDERA_PAYEE_ACCOUNT/.test(e.message) && /PRICE_TINYBARS/.test(e.message));
  });
});

describe("replay store", () => {
  it("reserve is a synchronous check-and-set", () => {
    const s = createReplayStore(tmpFile(), { log: quietLog });
    assert.equal(s.reserve("0.0.9-1-000000001"), true);
    assert.equal(s.reserve("0.0.9-1-000000001"), false);
    s.release("0.0.9-1-000000001");
    assert.equal(s.reserve("0.0.9-1-000000001"), true);
    s.redeem("0.0.9-1-000000001");
    assert.equal(s.reserve("0.0.9-1-000000001"), false);
  });
  it("persists redeemed ids and canonicalises legacy entries on load", () => {
    const file = tmpFile();
    writeFileSync(file, JSON.stringify(["0.0.09@1.5"]));
    const s = createReplayStore(file, { log: quietLog });
    assert.equal(s.isRedeemed("0.0.9-1-000000005"), true);
    s.redeem("0.0.9-2-000000001");
    assert.equal(createReplayStore(file, { log: quietLog }).isRedeemed("0.0.9-2-000000001"), true);
  });
  it("boots with an empty list (and logs) when the file is corrupt or the wrong shape", () => {
    for (const content of ["{not json", '{"a":1}', "[1,2]"]) {
      const file = tmpFile();
      writeFileSync(file, content);
      const errors = [];
      const s = createReplayStore(file, { log: { ...quietLog, error: (m) => errors.push(m) } });
      assert.equal(s.isRedeemed("0.0.9-1-000000001"), false);
      assert.match(errors[0], /Could not read/, content);
    }
  });
  it("an unwritable file still redeems in-process (a paid call is never failed by disk errors)", () => {
    const errors = [];
    const s = createReplayStore("/dev/null/nope/used.json", { log: { ...quietLog, error: (m) => errors.push(m) } });
    s.redeem("0.0.9-1-000000031");
    assert.equal(s.isRedeemed("0.0.9-1-000000031"), true);
    assert.match(errors[0], /Could not persist/);
  });
});

describe("transaction ids", () => {
  it("accepts the wallet and mirror forms and returns the canonical mirror form", () => {
    assert.equal(normaliseTxId("0.0.9@1733500000.038913427"), "0.0.9-1733500000-038913427");
    assert.equal(normaliseTxId("0.0.9-1733500000-038913427"), "0.0.9-1733500000-038913427");
    assert.equal(normaliseTxId("0.0.9@1733500000.5"), "0.0.9-1733500000-000000005");
  });
  it("strips leading zeros, so variants the mirror resolves to one transaction are one id here", () => {
    for (const v of ["0.0.011768477-1796594177-506864386", "00.0.11768477-1796594177-506864386",
      "0.0.11768477-01796594177-506864386", "0.0.11768477@1796594177.506864386"]) {
      assert.equal(normaliseTxId(v), "0.0.11768477-1796594177-506864386", v);
    }
  });
  it("rejects anything else", () => {
    for (const bad of ["nonsense", "", null, undefined, "0.0.9-1733500000-0389134270", "0.0.9", "0.0.9-1-2-3", "0.0.-9-1-2", "0.0.9-1-2?x=1"]) {
      assert.equal(normaliseTxId(bad), null, String(bad));
    }
  });
});
