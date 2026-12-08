// The HCS ledger: ordered, best effort, bounded, and never in the way of a paid answer.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createLedger } from "../src/ledger.mjs";
import { quietLog } from "./helpers.mjs";

describe("HCS ledger", () => {
  it("publishes entries in order, as versioned JSON", async () => {
    const sent = [];
    const l = createLedger({ topicId: "0.0.42", submit: async (m) => { sent.push(JSON.parse(m)); }, log: quietLog });
    for (let i = 0; i < 3; i++) assert.equal(l.record({ type: "call", n: i }), true);
    await l.idle();
    assert.deepEqual(sent.map((e) => [e.v, e.n]), [[1, 0], [1, 1], [1, 2]]);
    assert.deepEqual(l.status(), { topicId: "0.0.42", published: 3, dropped: 0, queued: 0, lastError: null, hashscan: "https://hashscan.io/testnet/topic/0.0.42" });
  });
  it("retries a failed submit once, then drops it and carries on with the next entry", async () => {
    let calls = 0;
    const ok = [];
    const submit = async (m) => { calls++; if (JSON.parse(m).n === 0) throw new Error("BUSY"); ok.push(m); };
    const l = createLedger({ topicId: "0.0.42", submit, log: quietLog, retryMs: 1 });
    l.record({ n: 0 }); l.record({ n: 1 });
    await l.idle();
    assert.equal(calls, 3);
    assert.deepEqual([l.status().published, l.status().dropped, l.status().lastError], [1, 1, "BUSY"]);
  });
  it("refuses entries over one 1024-byte chunk, and stops queueing when full, without throwing", async () => {
    let release;
    const l = createLedger({ topicId: "0.0.42", submit: () => new Promise((r) => { release = r; }), log: quietLog, maxQueue: 2 });
    assert.equal(l.record({ blob: "x".repeat(1100) }), false);
    assert.equal(l.record({ n: 1 }), true);
    assert.equal(l.record({ n: 2 }), true);
    assert.equal(l.record({ n: 3 }), false);
    assert.equal(l.status().dropped, 2);
    release();
  });
});
