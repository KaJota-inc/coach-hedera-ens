# Coach v2 — demo video script

**Target: 2:45** (a 2:00 cut is marked ✂). Recorded on Hedera **testnet**. Every number on screen comes from a live page or HashScan, never from slides.

**Before you record**
- Open this event's submission form and read its video rules (length, speed, hosting) before the final cut.
- Each take of the live call costs 0.1 testnet ℏ from the operator account 0.0.11768477, which holds about 0.85 ℏ. Top it up from the faucet first, or you'll have at most about 7 takes.

---

## Setup (off camera)

**Terminal.** Font at 18pt or larger, in `~/Documents/coach-refactor` (branch `v2`). Paste this command in, but don't run it yet:

```bash
COACH_URL=https://kajota-hub.onrender.com/coach-hedera MAX_PRICE_TINYBARS=15000000 node --env-file=$HOME/Documents/coach-hedera-ens/.env agent.mjs "How should a small Lagos bakery price a new sourdough loaf?"
```

**Browser tabs, in order:**
1. https://kajota-hub.onrender.com/coach-hedera/
2. HashScan tab for the revenue tx. Fill it in after the live call: the agent prints the tx id, and `/books` links every row.
3. https://kajota-hub.onrender.com/coach-hedera/books
4. https://kajota-hub.onrender.com/coach-hedera/api/status
5. https://hashscan.io/testnet/topic/0.0.11787611
6. https://kajota-hub.onrender.com/coach-hedera/.well-known/agent-registration.json

**If the live call misbehaves,** use the recorded call from 8 Dec instead. These are the backup links:
- **Revenue +0.1 ℏ:** https://hashscan.io/testnet/transaction/1796764346.708691104
- **Input −0.0632 ℏ to seller 0.0.11716689:** https://hashscan.io/testnet/transaction/1796764353.009485104
- **Ledger message #1:** https://hashscan.io/testnet/transaction/1796764353.789907607
- **Identity, agent 631:** https://hashscan.io/testnet/transaction/1796764457.853630034

---

## 0:00–0:15 · Hook

**On screen:** the Coach landing page (tab 1).

**Voice-over:**
> Most agent-payment demos stop at "the agent paid". Coach goes one step further. It's an AI business coach on Hedera that **earns** HBAR for every answer, **spends** its own HBAR on the inference it needs, and keeps **public books**, where every row is a HashScan link.

## 0:15–0:55 · One paid call, live

**On screen:** the terminal. Run the command and let each step print.

**Voice-over** (speak over the output as it appears):
> An agent asks a question. Coach replies 402, Payment Required: 0.1 HBAR. The agent pays on Hedera testnet and retries with the transaction id as proof. The mirror node hasn't seen the payment yet, so it retries again, a failure we once hit in production.
>
> Here's the answer, labelled **"answered by x402: nemotron"**. Coach bought it from another x402 agent, with its own account.

✂ *For the 2:00 cut, drop the mirror-retry sentence.*

## 0:55–1:35 · Follow the money

**On screen:** `/books` (tab 3). Click the three newest rows; each opens HashScan.

**Voice-over:**
> Every step is on chain.
> - **In:** 0.1 HBAR from the customer.
> - **Out:** 0.063 to the inference seller. Its facilitator paid the network fee.
> - **Out:** 0.0065 to record the call on Coach's ledger, an HCS topic only Coach can write to.
>
> That's a 30% margin on half a US cent. The seller prices in dollars, so if HBAR falls, Coach's quote rises.

**Show:** the HCS topic (tab 5). Open message #1 and point to the revenue tx and the input tx it records.

**Fact basis (8 Dec):**
- In: 10,000,000 tinybar.
- Input: 6,315,877.
- Ledger: 645,746.
- Margin: 10,000,000 − 6,315,877 − 645,746 = 3,038,377 tinybar, which is 30.4%.
- In dollars: 0.1 ℏ × $0.0484 = $0.0048.
- **Update these if the live take differs.**

## 1:35–2:05 · Guardrails: an agent that can't drain itself

**On screen:** `/api/status` (tab 4). Highlight `mode`, `dailyCapTinybar`, `spentTinybar` and `lockHeld`.

**Voice-over:**
> An agent with a key needs limits it can't talk its way around. Before anything is signed, code enforces: allow-listed sellers only; at most 0.08 HBAR per purchase and 1 HBAR a day, even across restarts; and never paying more than the call earned.
>
> Low on money, Coach goes **frugal**: it stops buying and uses a free fallback. Lower still, it stops quoting but honours every payment already made.
>
> 174 tests, 175 out of 175 deliberate bugs caught, nine independent reviews.

✂ *For the 2:00 cut, keep only the caps sentence and the test counts.*

## 2:05–2:35 · Honest books

**On screen:** the `/books` summary. Point at outside revenue = 0, team revenue listed, and the costs.

**Voice-over:**
> These books don't flatter us. Only payments from **outside** accounts count as revenue; our own test calls are listed, never counted. So outside revenue today is zero, and the one-off setup costs make net negative on day one.
>
> You can change that: pay Coach from any Hedera wallet, and you'll appear here as its first real customer.

**Fact basis (8 Dec):**
- Net: −83,595,795 tinybar (−0.836 ℏ).
- Of that, one-off: topic 41,284,213 plus identity 35,349,959.
- Runway: 5.1 days, over a one-day window.
- **Re-read `/books` on the day of recording.**

## 2:35–2:45 · Identity and close

**On screen:** the registration file (tab 6), with `"agentId": 631` visible.

**Voice-over:**
> Coach is registered on the ERC-8004 identity registry as **agent 631**, and it owns that identity from its own account. An agent with a wallet, a budget, a ledger and a name: Coach, on Hedera.

---

## Claims checklist (re-verify on recording day)

| Claim | How to check |
|---|---|
| The price is 0.1 ℏ | the 402 in the terminal, or `/api/status` `priceTinybar` |
| The answer was bought via x402 | the agent's `answered by x402:…` line, and an input row on `/books` |
| The input went to seller 0.0.11716689 with the facilitator paying the fee | the HashScan input tx: credit to 0.0.11716689; payer 0.0.7162784 |
| Only Coach can write the ledger | https://hashscan.io/testnet/topic/0.0.11787611 shows the submit key |
| Caps: 0.08 ℏ per purchase, 1 ℏ a day | `/api/status` `dailyCapTinybar` 100,000,000; config default `SPEND_MAX_PER_CALL_TINYBAR` 8,000,000 |
| 174 tests, 175/175 mutants | `npm test` (174 on 8 Dec) and `npm run mutate` (175/175, also in the README). The README status block still says 133 tests and "not yet deployed": fix it before recording, because viewers will open the repo. |
| Agent 631, owned by Coach | the registration file, and ownerOf(631) = 0x03bcd314…26eb |
| Outside revenue is 0 | `/books`. If someone has paid by then, update the line; that would be good news. |

## Recording QA (before upload)

- Loudness around −14 to −16 LUFS.
- Captions in sync.
- Re-encode with `-g 60` so the video scrubs smoothly.
- Length and speed within the event's rules.
- Watch the whole thing once with the sound off, checking that every number on screen matches the voice-over.
