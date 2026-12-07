// Coach buys its own input: one chat completion per paid call, from a third-party x402 seller on Hedera
// (paid through the seller's facilitator, which submits the transfer and pays the network fee). The spend
// policy authorises every purchase before anything is signed; see spend-policy.mjs.
//
// Privacy: the customer's question is forwarded to the seller. Stated on the landing page.
import { x402Client, wrapFetchWithPayment } from "@x402/fetch";
import { decodePaymentResponseHeader } from "@x402/core/http";

const SYSTEM = "You are Coach, a concise business coach for small traders and makers in emerging markets. " +
  "Give 3 numbered, practical steps (under 120 words) that the person can act on this week.";

// `scheme` is the x402 SchemeNetworkClient that signs Hedera transfers (ExactHederaScheme in production).
export function createInputBuyer({ url, model, network, scheme, policy, balance, fetch: fetchImpl = fetch, timeoutMs = 25_000, log = console }) {
  return async function buy(question, { revenueTinybar }) {
    let ticket = null;
    let chosen = null;
    let created = false;
    let refusal = null;
    const client = new x402Client()
      .register(network, scheme)
      .setSpendControls({ allowedAssets: [{ network, asset: "0.0.0", maxAmountPerPayment: String(policy.maxPerCallTinybar) }] })
      .registerPolicy((_v, reqs) => {
        const ok = policy.select(reqs);
        for (const r of ok) policy.observeQuote(Number(r.amount));
        return ok;
      })
      .onBeforePaymentCreation(async ({ selectedRequirements: r }) => {
        // One purchase per buy(): a library retry that asks to sign a second payment is refused, so no ticket
        // is ever overwritten (and left unsettled).
        if (ticket) { refusal = "second_payment_refused"; return { abort: true, reason: refusal }; }
        let bal;
        try { bal = await balance(); } catch { bal = NaN; }
        const a = policy.authorise({ payTo: r.payTo, amount: Number(r.amount), balanceTinybar: bal, revenueTinybar });
        if (!a.ok) { refusal = a.reason; return { abort: true, reason: a.reason }; }
        ticket = a;
        chosen = { tinybar: Number(r.amount), seller: r.payTo };
      })
      .onAfterPaymentCreation(async () => { created = true; });
    const pay = wrapFetchWithPayment(fetchImpl, client);

    let res;
    try {
      res = await pay(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, max_tokens: 300, messages: [{ role: "system", content: SYSTEM }, { role: "user", content: question }] }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      // Signed but no answer (timeout, dropped connection): the facilitator may still have settled. Count it.
      ticket?.settle({ status: created ? "unknown" : "not_paid" });
      return { ok: false, reason: refusal ?? `purchase failed: ${e.message}` };
    }

    let settlement = null;
    const header = res.headers.get("payment-response");
    if (header) { try { settlement = decodePaymentResponseHeader(header); } catch { settlement = null; } }
    const txId = settlement?.transaction ?? null;
    if (ticket) {
      // A reported failure after signing is still counted: the signed transfer stays valid for ~2 minutes.
      ticket.settle({ status: !created ? "not_paid" : settlement?.success === true ? "paid" : "unknown", txId });
    }
    if (res.status === 402) return { ok: false, reason: refusal ?? "seller still asks for payment" };
    if (!res.ok) return { ok: false, reason: `seller answered ${res.status}`, purchase: txId && { txId } };

    let answer = null;
    try { answer = (await res.json())?.choices?.[0]?.message?.content?.trim() || null; } catch { /* below */ }
    const purchase = ticket ? { txId, settled: settlement?.success === true, ...chosen } : null;
    if (!answer) return { ok: false, reason: "seller returned no answer", purchase };
    log.log(`bought input from seller: tx ${txId ?? "?"}`);
    return { ok: true, answer, model, purchase };
  };
}
