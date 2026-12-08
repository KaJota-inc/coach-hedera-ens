// Coach's ledger on HCS: one message per paid call (what came in, what Coach bought to answer it, the price),
// submitted with Coach's own key to a topic whose submit key is that key, so only Coach can write it and anyone
// can read it from the mirror node. The message fee is a cost and shows in the books like any other.
// Best effort by design: publishing never delays or fails the answer the customer paid for. A retry after a
// submit that timed out but did reach consensus can publish an entry twice; readers dedupe on revenue.tx.
import { Client, PrivateKey, TopicMessageSubmitTransaction } from "@hashgraph/sdk";

const MAX_BYTES = 1024; // one HCS chunk: a single fee, a single sequence number
const RETRY_MS = 5_000;

// `submit(message)` resolves when the message reached consensus; injectable so tests need no network.
export function createLedger({ topicId, submit, log = console, maxQueue = 100, retryMs = RETRY_MS }) {
  const queue = [];
  let draining = false;
  let published = 0, dropped = 0, lastError = null;

  async function drain() {
    if (draining) return;
    draining = true;
    while (queue.length) {
      const item = queue[0];
      try {
        await submit(item.json);
        published++;
        queue.shift();
      } catch (e) {
        lastError = e.message;
        if (item.retried) { queue.shift(); dropped++; log.error(`ledger message dropped after a retry: ${e.message}`); continue; }
        item.retried = true;
        await new Promise((r) => setTimeout(r, retryMs));
      }
    }
    draining = false;
  }

  function record(entry) {
    const json = JSON.stringify({ v: 1, ...entry });
    if (Buffer.byteLength(json) > MAX_BYTES) { dropped++; log.error("ledger entry over 1024 bytes; not published"); return false; }
    if (queue.length >= maxQueue) { dropped++; log.error("ledger queue full; entry not published"); return false; }
    queue.push({ json, retried: false });
    drain().catch((e) => log.error(`ledger drain failed: ${e.message}`));
    return true;
  }

  const status = () => ({ topicId, published, dropped, queued: queue.length, lastError,
    hashscan: topicId ? `https://hashscan.io/testnet/topic/${topicId}` : null });
  return { record, status, idle: async () => { while (draining || queue.length) await new Promise((r) => setTimeout(r, 10)); } };
}

// The real submitter: TESTNET only, paid by Coach's account. `keyDer` is the DER string (see wallet.mjs).
export function hcsSubmitter({ account, keyDer, topicId }) {
  const client = Client.forTestnet().setOperator(account, PrivateKey.fromStringDer(keyDer));
  return async (message) => {
    const tx = await new TopicMessageSubmitTransaction({ topicId, message: String(message) }).execute(client);
    const receipt = await tx.getReceipt(client);
    return { txId: tx.transactionId.toString(), sequence: Number(receipt.topicSequenceNumber) };
  };
}
