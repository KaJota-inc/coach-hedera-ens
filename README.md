# Coach x402 on Hedera

**An AI business coach that earns HBAR per answer, pays another agent for the inference it uses, and keeps public books where every row is a HashScan link.**

A customer (an agent, or a person with any Hedera wallet) asks a question and gets **HTTP 402 Payment Required** with a price. They pay in HBAR on **Hedera testnet**, and Coach answers exactly once per payment. To answer, Coach buys a chat completion from a third-party x402 seller on Hedera with **its own account**, under a spend policy enforced in code. Every call is then written to an **HCS topic** only Coach can write to, and the profit and loss is rebuilt from the public mirror node at [`/books`](#endpoints).

First built for **ETHGlobal Agentic Markets** (Dec 2026) · [Showcase](https://ethglobal.com/showcase/coach-x402-on-hedera-ny4f9) · [v1 demo video](https://youtu.be/zUAZzEKEctE) · **[v2 demo video](https://youtu.be/3OKA9-znw5M)** (3:17, live call on testnet, 9 Dec 2026)

> **Status (8 Dec 2026).** v2 is **live on Hedera testnet** at [kajota-hub.onrender.com/coach-hedera](https://kajota-hub.onrender.com/coach-hedera/), built from this branch (`post-submission`). It has 174 tests, catches 175 of 175 mutants and has been independently reviewed. Coach's account is `0.0.11787610`, its ledger is HCS topic [`0.0.11787611`](https://hashscan.io/testnet/topic/0.0.11787611), and it is ERC-8004 **agent 631** ([registration](https://hashscan.io/testnet/transaction/1796764457.853630034)). Its first paid call, with input bought and recorded, is in the table below. No outside customer has paid yet, and [`/books`](https://kajota-hub.onrender.com/coach-hedera/books) says so. The judged v1 submission is `main` (`3653d35`) and is unchanged.

## Old versus new

| | v1 (submitted, `main`) | v2 (`post-submission`, live) |
|---|---|---|
| Earns | HBAR per call, verified on the mirror node | Same, plus a pay-from-your-own-wallet path (no signing needed) |
| Spends | Nothing; holds no key | Buys one inference call per paid call from another x402 agent, from its own account |
| Price | Fixed 0.1 ℏ | Adapts to what its input costs, and each quote is honoured at the price it was issued at |
| Revenue claims | A feed of payments, with team tests tagged | Books that count only redeemed, full-price payments from **outside** accounts; costs include every fee |
| Record | Mirror node only | Plus one HCS ledger message per call, submitted with Coach's key |
| Identity | None | ERC-8004 agent 631 on the Hedera testnet IdentityRegistry, owned by Coach's own account; registration file served at `/.well-known/agent-registration.json` |
| When money runs low | n/a | Frugal: stops buying and answers from its fallback. Shutdown: stops quoting (503); already-quoted payments are still honoured |
| Liveness | Manual | Scheduled runner (liveness check plus one team-labelled call every 6 h) and a "Today" strip on `/books` |

## The economic model

These are the on-chain figures from Coach's first live paid call (8 Dec 2026, testnet). The exchange rate is from the mirror node that day: 1 ℏ = $0.0484.

| Per paid call | tinybar | ℏ | USD | On chain |
|---|---:|---:|---:|---|
| Revenue: the floor price | 10,000,000 | 0.1 | $0.00484 | [payment](https://hashscan.io/testnet/transaction/1796764346.708691104) |
| Input: one chat completion from the seller (priced at $0.003, paid in HBAR; quotes ranged 6,160,041–6,315,877 tinybar on 7–8 Dec) | −6,315,877 | −0.0632 | −$0.00306 | [purchase](https://hashscan.io/testnet/transaction/1796764353.009485104) |
| Ledger: one HCS message | −645,746 | −0.0065 | −$0.00031 | [message #1](https://hashscan.io/testnet/transaction/1796764353.789907607) |
| **Gross margin** | **3,038,377** | **0.0304** | **$0.00147 (30%)** | |

The facilitator pays the network fee on Coach's purchase, and the customer pays the fee on their own payment. The arithmetic: 10,000,000 − 6,315,877 − 645,746 = 3,038,377.

**Adaptive price.** The quote is `max(floor, (input + overhead) × 1.3)`, capped at `PRICE_MAX_TINYBARS`. The overhead is 1,000,000 tinybar, a deliberately generous allowance for the ledger. The seller prices in dollars, so when HBAR falls the input costs more HBAR. Above 6,692,308 tinybar of input, the price rises: (6,692,308 + 1,000,000) × 1.3 = 10,000,000.

**Never at a loss.** Coach refuses to buy an input that costs more than the call earned minus the ledger overhead. It then answers from its free fallback (Gemini, or a template), and the answer says which source it came from.

**Caps** (all configurable, all enforced before anything is signed):

| Cap | Default |
|---|---|
| Per purchase | 0.08 ℏ |
| Per UTC day, persisted across restarts | 1 ℏ, about 16 purchases |
| Reserve floor (stop buying below it) | 1 ℏ |
| Hard floor (stop quoting below it) | 0.2 ℏ |
| Seller | Allow-listed accounts only |
| Asset and network | HBAR on testnet only |

The x402 client library's own spend control caps each payment again, independently.

**Runway** is the balance divided by the average daily cost, computed on `/books` from the mirror node.

## What we got wrong first

We made three mistakes. Each was found in review or in production, fixed, and is now replayed by `npm run failure-modes` against the current code: reverting each fix makes that script fail.

1. **Paid, then quit (7 Dec 2026, 15:32 UTC).** Our agent paid 0.1 ℏ ([`0.0.11768477@1796657515.001573189`](https://hashscan.io/testnet/transaction/1796657519.038368104), `SUCCESS`). The live server, an older build, then answered "transaction not found on mirror node (yet)" with no `retryable` flag, and the agent gave up on a call it had already paid for. We redeemed it by hand. The fix: [`src/retry.mjs`](src/retry.mjs) treats mirror lag, 429 and 5xx as retryable even from servers that predate the flag.
2. **A payee spelled `0.0.05005`.** The mirror node prints `0.0.5005`, and account ids were compared as strings, so every payment looked underpaid and every payer lost their call. The fix: account ids are canonicalised at boot.
3. **One payment, many calls.** `0.0.9-1-50`, `0.0.09-1-50` and `0.0.9@1.000000050` are one transaction, but they were three replay keys. The fix: ids are canonicalised before any lookup or replay check. With the fix reverted, the failure-mode script buys three calls with one payment.

While building v2 we also caught one of our own design bugs before it shipped. Quote nonces were deterministic per second, so everyone quoted in the same second would have shared a wallet claim token. Anyone polling for quotes could then have redeemed other people's wallet payments. Every quote now carries a random salt, and a test pins it.

## How a paid call works

```text
customer                                Coach                                  Hedera / seller
  │ GET /api/coach?q=...                    │                                       │
  │────────────────────────────────────────▶│                                       │
  │ 402 {payTo, price, memo: coach-x402:<nonce>, claimToken}                        │
  │◀────────────────────────────────────────│                                       │
  │ TransferTransaction(price → payTo, memo) ──────────────────────────────────────▶│
  │ GET /api/coach  X-PAYMENT: <tx id>                                              │
  │   + X-PAYMENT-SIGNATURE (agents) or X-PAYMENT-CLAIM (wallets)                   │
  │────────────────────────────────────────▶│ verify on the mirror node ───────────▶│
  │                                         │ spend policy → x402 purchase ────────▶│ seller (via facilitator)
  │                                         │ HCS ledger message ──────────────────▶│ topic
  │ 200 {answer, source, input: {txId}}     │                                       │
  │◀────────────────────────────────────────│                                       │
```

1. **Quote.** The nonce is `<issuedAt>.<price>.<salt>.<HMAC>`. It is stateless and readable by anyone, but only this server can mint one, and it binds the price. The private `claimToken` is a domain-separated HMAC of the nonce and never goes on-chain.
2. **Pay.** A `TransferTransaction` to `payTo` with memo `coach-x402:<nonce>`.
3. **Prove.** Agents sign the canonical tx id with the paying key. Wallets that can't sign send the claim token instead, which only the requester received. Either way, someone watching the ledger can't redeem the payment first.
4. **Verify** ([`src/payments.mjs`](src/payments.mjs)). A payment buys one call if and only if all of these hold:

   | # | Check | Rejection `code` |
   |---|---|---|
   | 1 | The id parses and is canonicalised | `malformed_tx_id` |
   | 2a | The signature verifies against the payer's current on-chain key, checked *before* anything is reserved | `malformed_signature`, `bad_signature`, `mirror_error` |
   | 2b | Or the claim token matches the nonce in this payment's memo, also checked before reserving | `malformed_claim`, `bad_claim` |
   | 3 | Not redeemed and not being redeemed (synchronous check-and-set) | `already_used`, `in_progress` |
   | 4 | The mirror's parent record is exactly that id, with result `SUCCESS` | `not_found` (retryable), `id_mismatch`, `tx_failed` |
   | 5 | Consensus at most `MAX_PAYMENT_AGE_S` ago | `too_old` |
   | 6 | The memo nonce is ours, for this payee, and was paid while the quote was valid (judged at consensus time) | `bad_memo`, `bad_nonce` |
   | 7 | The payee's net gain, excluding staking rewards, covers the **quoted** price (and never less than the floor) | `underpaid` |

5. **Answer.** If Coach is active and the purchase is profitable, it buys a chat completion ([`src/inputs.mjs`](src/inputs.mjs)) and returns the seller's settlement tx id with the answer. Otherwise it answers from Gemini or the template. In both cases it records a ledger entry.

## Payment and spend integrity

Each guard has a test that fails when the guard is removed. [`scripts/mutate.mjs`](scripts/mutate.mjs) neutralises the guards one at a time across the payment path, the books and the spend policy, and `npm test` must catch every mutant (175 of 175 on 8 Dec 2026; a mutant that hangs the suite counts as a survivor). An independent review of the pay and spend paths (7 Dec 2026) found no critical or high issues. It found two medium ones, both now fixed and tested:
- A seller reporting a failed settlement, while submitting Coach's signed transfer anyway, escaped the daily cap. Any signed purchase is now counted unless settlement is proven.
- A missing or corrupt spend-state file reset the cap. It now persists, and fails closed.

It also found six low ones. Five are fixed:
- The books attributed team money by fee payer only.
- The books did not deduplicate rows.
- A sweep memo could hide a cost.
- The claim token was not marked `no-store`.
- An offer could make Coach the fee payer.

The sixth, v1 quotes rejected at deploy, is listed under known limits.

A second, fresh review of those fixes found that three of them were incomplete. All are now closed, each with a test built from the reviewer's probe:
- **Fee-payer guard.** It compared strings, but the signer parses `0.0.05005` or `0.0.5005-abcde` as Coach. Only a canonical account other than Coach is now accepted, and a missing fee payer is rejected.
- **Books deduplication.** Rows were deduplicated by transaction id, so a failed duplicate record could hide the real fee. Rows are now deduplicated by consensus record. Scheduled executions, which move real HBAR, are kept as costs.
- **Sweeps.** Coach's outflow first covers every non-team credit in the transaction (outsiders, fees, staking accounts); only the rest counts as a withdrawal. Neither a team-to-team shuffle nor a team credit funded from elsewhere, such as a staking reward, can hide a payment to anyone else. Before the rule runs, staking rewards are moved back onto 0.0.800, so its own fee share counts as a credit. A transfer list that does not provably sum to zero in whole tinybar excludes nothing. Third, fourth and fifth reviews each found a way around an earlier version of this rule. One known over-count remains: when a team account pays a sweep's fee, that fee is charged to Coach. It overstates costs and hides nothing.

That review also found two smaller issues, both fixed. First, an operator pause dropped ledger entries for calls Coach still served. Second, the ledger's team flag disagreed with the books. Separately, a failed save of the spend state now stops buying until a save succeeds. Coach retries the save at most every 5 s, logs an outage once, probes the disk at boot, and keeps a copy of any state file it cannot trust (a copy, never a move: the fail-closed file stays until it is atomically replaced). `TEAM_ACCOUNTS` now rejects Coach's own account and system accounts (0.0.1–0.0.1000), either of which would hide fees or rewards.

A sixth review found three older ways for spend to escape the daily cap, now closed:
- **A crash mid-purchase.** Before, a purchase was saved only once it settled, so a crash lost it. Each purchase is now written to disk as a reservation before anything is signed (write-ahead); without a saved reservation there is no purchase. At the next boot, any reservation left open counts as spent.
- **A clock stepping back across midnight.** This used to start a fresh day. The day now only rolls forward; a state dated after the clock is kept until the clock catches up.
- **Two instances on one state file.** Each used to get a full budget. A lock file with a heartbeat now lets one instance buy at a time. A graceful shutdown releases the lock; after a crash it goes stale in 2 minutes, during which the new instance answers without buying.

A seventh review found the lock was not enough: an instance that took it over still bought against the state it had read at boot (36M signed on a 20M cap), and an instance without the lock could still overwrite the file. Now an instance re-reads the state from disk every time it takes the lock, writes only while it holds the lock, and checks the lock before any other check on a purchase. An eighth review showed that judging a lock stale by its timestamp failed under clock skew: with clocks 121 s apart, two real processes signed 371k against a 200k cap. The lock no longer compares another machine's time with this one. A holder on the same host is alive while its process is. A holder on another host is presumed dead only after its heartbeat counter has stood still for 2 minutes of this instance's own monotonic clock, and heartbeats run on a timer, so an idle holder still looks alive. After writing a reservation, Coach re-checks that it still holds the lock and signs nothing if not. The reviewer's two-process race probe now stays within the cap at ±121 s of skew, and the same probe still catches the old code (384k on a 200k cap). Within a running process, a forward jump of the wall clock no longer opens a new day unless monotonic time agrees.

Remaining limits, by design:
- The lock is best effort. It stops a second process started by mistake, not a hostile one.
- Across hosts, a holder whose event loop is blocked for 2 minutes can be taken over.
- Across a restart only the wall clock is known, so a clock set a day ahead at boot opens a new day's budget. Taking the day from the mirror node's consensus time would close this.
- **Supported deployment: one instance, one local disk.** This is what `render.yaml` ships, since Render attaches a disk to a single instance. A ninth review showed the lock is not safe in two other layouts: containers that share a hostname, where another container's pid is invisible so a live holder looks dead, and a state file on a network filesystem, where a stalled writer can overwrite a newer holder's state. In probes these exceeded the cap by 5–60%. Safety in those layouts would need an append-only spend journal or SQLite with a transaction around check-and-reserve. Do not run Coach that way.

| Attack or failure | Defence |
|---|---|
| Front-running a payment seen on the ledger | Payer signature, or a claim token the ledger never sees |
| Guessing or reusing a claim token | 128-bit HMAC, domain-separated, unique per quote (random salt) |
| Paying an old, lower price after the price rose | The price is inside the MAC'd nonce; editing it fails the MAC |
| Blocking the real payer with a bogus attempt | Authentication before reservation, on both paths |
| Concurrent or spelling-variant replay | Synchronous reserve and canonical ids |
| Coach overspending | Seller allow-list, testnet HBAR only, per-call and daily caps (persisted), a reserve floor that counts in-flight and just-settled spend, and never paying more than the call earned |
| A purchase whose outcome is unknown or reported failed after signing | Counted as spent: the signed transfer could still be submitted, so the cap errs towards spending less |
| Leaking Coach's key | Read only from `COACH_ACCOUNT_KEY`; non-enumerable in config, so no log or JSON includes it; errors never echo it; the setup script writes it to a 0600 file and never prints it |
| Inflated books | Only redeemed, full-price payments count, from parent records, each consensus record once; "team" means the fee payer or any debited account is the team's; every outflow is a cost, including fees on failed transactions; paging stops at the account's creation time |
| XSS through memos (anyone can write one) | Pages render every value with `textContent` |

**Known limits.**
- **Replay file loss.** If the replay file is lost, payments younger than `MAX_PAYMENT_AGE_S` could be redeemed again.
- **Bearer proofs in transit.** Proof headers work like a bearer token until they are redeemed, so use HTTPS.
- **Outside versus team is by account.** A builder paying from a fresh, unlisted account would count as outside revenue. The books can't tell, and we say so.
- **Ledger publishing is best effort.** It is retried once and then counted as dropped. A timed-out retry can publish an entry twice; readers dedupe on `revenue.tx`.
- **The seller sees the question.** Your question is forwarded to the inference seller.
- **Deploying v2 rejects v1 quotes.** The nonce format changed, so a payment made against a v1 quote in the 10 minutes before the deploy is refused. Deploy when quiet.
- **Spend state must persist.** Keep `SPEND_STATE_FILE` on persistent storage (`render.yaml` uses the disk). If the file is unreadable, Coach treats the day as fully spent rather than starting again at zero. A file that is simply missing still means a fresh day, so if the disk is not mounted, the cap resets: check the mount after any change to the Render dashboard, which can override `render.yaml`. Run one instance per state file. A second one stays frugal while the first holds the lock.
- **Testnet only.**

## On-chain proof (Hedera testnet, v1 account)

- **First paid call** (6 Dec 2026, 21:56:22 UTC): [`0.0.11768477@1796594177.506864386`](https://hashscan.io/testnet/transaction/1796594182.209422104), `SUCCESS`, 0.1 ℏ to the v1 payee `0.0.11768485`.
- **Nine more payments** through the hardened path on 7 Dec (10:56–15:32 UTC). All ten v1 payments came from the team's own agent [`0.0.11768477`](https://hashscan.io/testnet/account/0.0.11768477), so none of them counts as revenue.
- **v2 runs on a new account,** created by `npm run setup-coach`, because the v1 payee's key was never saved. That is why v2's setup script saves the key before it creates the account.

## Run it

Requires Node 22+.

```bash
npm install
npm test                 # 174 tests: stubbed mirror node and seller, no network
npm run failure-modes    # replays the three incidents against the current code
npm run mutate           # removes each guard in turn; every mutant must be caught
npm start                # http://localhost:4021 (earns only; spends nothing without COACH_ACCOUNT_KEY)
```

To make Coach spend, from a testnet operator account in `.env`:

```bash
npm run setup-coach      # dry run: prints what it would do
npm run setup-coach -- --yes 10   # creates Coach's account (10 ℏ) and its ledger topic; key → ~/.config/coach-hedera/coach.env (0600)
```

Then set the host's secret env: `HEDERA_PAYEE_ACCOUNT`, `COACH_ACCOUNT_KEY`, `LEDGER_TOPIC_ID` and `INPUT_SELLERS=0.0.11716689`. After deploying, set `PUBLIC_URL` and run `scripts/register-identity.mjs` (dry run first) to get `AGENT_ID`.

### Configuration

| Variable | Default | |
|---|---|---|
| `HEDERA_PAYEE_ACCOUNT` | required | Coach's account: it is paid into, and spends from, this account |
| `NONCE_SECRET` | random per boot (warns) | HMAC key for quotes and claim tokens; at least 16 chars |
| `PRICE_TINYBARS` / `PRICE_MAX_TINYBARS` / `PRICE_MARGIN_BPS` | `10000000` / `50000000` / `3000` | Floor price, ceiling, and margin over input + overhead |
| `COACH_ACCOUNT_KEY` | unset: Coach never spends | Coach's private key (DER or 64-hex ECDSA); a secret |
| `INPUT_SELLERS`, `INPUT_URL`, `INPUT_MODEL` | none, rhizo chat, `nvidia/nemotron-3.5-bolt` | Who Coach may pay, and for what |
| `SPEND_MAX_PER_CALL_TINYBAR` / `SPEND_DAILY_CAP_TINYBAR` | `8000000` / `100000000` | Spend caps |
| `SPEND_RESERVE_FLOOR_TINYBAR` / `SHUTDOWN_FLOOR_TINYBAR` | `100000000` / `20000000` | Frugal below the first; stop quoting below the second |
| `LEDGER_OVERHEAD_TINYBAR` | `1000000` | Allowance for ledger fees per call |
| `LEDGER_TOPIC_ID` | unset | HCS topic for the ledger |
| `PUBLIC_URL`, `AGENT_ID` | unset | For the ERC-8004 registration file |
| `PAUSED` | off | Stop quoting (graceful shutdown) |
| `TEAM_ACCOUNTS` | empty | Own accounts: listed, never counted as revenue. `0.0.x` only; not Coach's account, not 0.0.1–0.0.1000 |
| `NONCE_TTL_S` / `MAX_PAYMENT_AGE_S` / `PROOFS_PER_MIN` / `TRUST_PROXY` | `600` / `1800` / `30` / off | As in v1 |
| `GEMINI_API_KEY` | off | Fallback answers; template if unset |

An invalid value, or an inconsistent pair such as a shutdown floor above the reserve floor, stops the server at boot.

### Endpoints

| | |
|---|---|
| `GET /` | Landing page: live 402, wallet pay panel, live mode |
| `GET /api/coach?q=…` | The paid endpoint |
| `GET /books`, `GET /api/books` | Public P&L from the mirror node; every row is a HashScan link |
| `GET /api/status` | Mode (active / frugal / shutdown), current price, balance, today's spend, ledger status |
| `GET /api/feed` | v1 earnings feed |
| `GET /.well-known/agent-registration.json` | ERC-8004 registration file |
| `GET /healthz` | Liveness |

## Layout

```text
server.mjs              entry: config, Coach's signing scheme, ledger, server
src/payments.mjs        402 terms, price-bound nonces, claim tokens, verification
src/spend-policy.mjs    caps, floors, modes, adaptive price
src/inputs.mjs          buying inference through x402 (@x402/fetch + @x402/hedera)
src/wallet.mjs          Coach's key → x402 Hedera signer
src/ledger.mjs          HCS ledger publisher
src/books.mjs           P&L from the mirror node
src/app.mjs             routes; ERC-8004 registration file
src/config.mjs, txid.mjs, replay-store.mjs, rate-limit.mjs, coach.mjs, feed.mjs, coalesce.mjs, retry.mjs
agent.mjs               paying agent
scripts/                setup-coach, register-identity, failure-modes, mutate
.github/workflows/      coach-runner (off until RUNNER_ENABLED=true)
```

Feedback for the Hedera team is in [FEEDBACK.md](FEEDBACK.md). Code was written with Claude Code (Anthropic) as a pair programmer.
