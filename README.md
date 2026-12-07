# Coach x402 on Hedera

A pay-per-call AI coaching endpoint. An agent asks a question, receives **HTTP 402 Payment Required** with a price, pays in HBAR on **Hedera testnet**, and retries with the transaction id as proof. The server checks the payment against the public Hedera mirror node and answers exactly once per payment. It holds no Hedera keys and uses no facilitator.

Built for **ETHGlobal Agentic Markets** (Dec 2026) · [Showcase](https://ethglobal.com/showcase/coach-x402-on-hedera-ny4f9) · [Demo video](https://youtu.be/zUAZzEKEctE)

> **Which code is which.** The judged submission is the `main` branch (`3653d35`): the 402 handshake, mirror-node verification and a replay guard, built in the event's final hour. This `post-submission` branch adds, after the deadline: a paying agent, real paid calls on testnet, payment hardening (payer signatures, quote nonces, freshness, persistence), Gemini answers, a live earnings page, and this restructure.

![How a paid call works](docs/screenshots/screenshot-2-how-it-works.png)

## How a paid call works

```text
agent                                   Coach server                         Hedera
  │ GET /api/coach?q=...                     │                                   │
  │─────────────────────────────────────────▶│                                   │
  │ 402 {payTo, price, memo: coach-x402:<nonce>}                                 │
  │◀─────────────────────────────────────────│                                   │
  │ TransferTransaction(price → payTo, memo)                                     │
  │─────────────────────────────────────────────────────────────────────────────▶│
  │ GET /api/coach  X-PAYMENT: <tx id>                                           │
  │                 X-PAYMENT-SIGNATURE: <payer's signature over the tx id>      │
  │─────────────────────────────────────────▶│ GET /accounts/{payer}  (key)      │
  │                                          │ GET /transactions/{tx id}         │
  │                                          │──────────────▶ mirror node        │
  │ 200 {answer}  X-PAYMENT-RESPONSE: {settled, txId, paid}                      │
  │◀─────────────────────────────────────────│                                   │
```

1. **Quote.** An unpaid request gets `402` with x402-style terms: network `hedera-testnet`, asset HBAR, `maxAmountRequired` (default 10,000,000 tinybar = 0.1 ℏ), `payTo`, and a quote nonce valid for 10 minutes. The nonce is `<issuedAt>.<HMAC>`, which is stateless, so anyone can read it but only this server can mint one.
2. **Pay.** The agent sends a `TransferTransaction` to `payTo` with memo `coach-x402:<nonce>`.
3. **Prove.** It retries with `X-PAYMENT: <transaction id>` (wallet form `0.0.x@s.n` or mirror form `0.0.x-s-n`) and `X-PAYMENT-SIGNATURE`, a hex signature by the paying account's key over the canonical id. The id is public on-chain, but the signature is not, so someone watching the ledger cannot redeem the payment first.
4. **Verify** ([`src/payments.mjs`](src/payments.mjs)). A payment buys one call if and only if all of these hold:

   | # | Check | Rejection `code` |
   |---|---|---|
   | 1 | The id parses and is reduced to one canonical form (no leading zeros, 9-digit nanos) | `malformed_tx_id` |
   | 2 | The 64-byte signature verifies against the payer account's current key on the mirror node (ECDSA secp256k1 or Ed25519; key lists fail closed). This is checked *before* anything is reserved | `malformed_signature`, `bad_signature`, `mirror_error` |
   | 3 | The id has not been redeemed and is not being redeemed right now (synchronous check-and-set) | `already_used`, `in_progress` |
   | 4 | The mirror's parent record is exactly that transaction id, and its result is `SUCCESS` (a failed duplicate cannot shadow a successful record) | `not_found` (retryable), `id_mismatch`, `tx_failed` |
   | 5 | Consensus time is at most `MAX_PAYMENT_AGE_S` (30 min) before now | `too_old` |
   | 6 | The memo carries a nonce this server issued for this payee, and the payment reached consensus while that quote was valid. This is judged at consensus time, so mirror lag or retries never expire a quote that was paid in time | `bad_memo`, `bad_nonce` |
   | 7 | The payee's net HBAR gain, excluding any staking reward, is at least the price | `underpaid` |

5. **Answer.** The answer comes from Gemini (`gemini-2.5-flash`) when `GEMINI_API_KEY` is set, and from a fixed template otherwise or on any Gemini error, so a paid call is always answered. The `X-PAYMENT-RESPONSE` header carries `{settled, network, txId, paid}`.

A rejected proof returns `402` with `error`, a machine-readable `code`, `retryable`, and fresh terms. Mirror-node lag (`not_found`), a concurrent redemption, and mirror 429 or 5xx errors are `retryable: true`, so the agent waits instead of giving up on a payment it has already made.

## Payment integrity

Each defence has a test that fails when the defence is removed: every guard in `src/` was neutralised in turn, and all 56 such mutants were caught by `npm test`. An independent review of the payment path found no way for one payment to buy two calls, or for anyone but the payer to redeem one. It did find two ways a payer could lose a call they had paid for: quote expiry measured at verification time instead of consensus time, and a busy mirror reported as a bad signature. Both are fixed and tested.

| Attack | Defence |
|---|---|
| Front-running: copy a tx id from the ledger and redeem it first | Payer signature over the id, checked against the on-chain key |
| Blocking the real payer with a bogus in-flight attempt | Signature checked before the id is reserved |
| Concurrent replay of one id | Synchronous reserve; of N concurrent requests exactly one succeeds |
| Replay with `0.0.09-…`, `00.0.9-…` or `0.0.9@…` variants (the mirror resolves them all to one tx) | Ids canonicalised before any lookup or replay check |
| Replay after a restart | Redeemed ids persisted atomically (`data/used-txids.json`; a Render disk in production) |
| An old or unrelated transfer to the payee | HMAC quote nonce in the memo (bound to the payee, 10-minute TTL, checked at consensus time) and a consensus-age limit |
| A payee set to a system account, where fees or staking rewards could look like payments | Accounts 0.0.1 to 0.0.1000 refused at boot |
| Staking reward or child record counted as payment | Net transfer on the parent record only, minus staking rewards |
| Mis-configuration that silently accepts any amount (e.g. `PRICE_TINYBARS=abc` → `NaN`) | Config validated at boot; the server refuses to start |
| Malformed `Host` header crashing the process | Fixed URL base and a top-level error handler |
| Flooding the mirror node with proofs, or via the public feed, so that its rate limit stalls verification | 30 proofs per minute per IP. Behind proxies (`TRUST_PROXY=1`) the key is the rightmost public, well-formed `X-Forwarded-For` hop, so injected left-hand entries are ignored and clients don't share the proxy's bucket. Without a proxy the header is ignored; the feed makes at most one mirror request per 10 s, shared by concurrent callers and cached on failure |

**Known limits.**
- **Replay file loss.** If the replay file is lost (not merely restarted), payments younger than `MAX_PAYMENT_AGE_S` could be redeemed again.
- **The proof is a bearer token until it is redeemed.** The signature covers the transaction id, not the question, so anyone who sees the header pair in transit could spend it first. The agent refuses to send proofs over plain HTTP except to localhost.
- **Only the fee-paying account can redeem.** A payment fails closed if it comes from a threshold or key-list account, a scheduled transaction, an EVM relay, or a sponsor paying on someone else's behalf. The HBAR is then spent without a call.
- **Proxy chain unverified.** That the rightmost public `X-Forwarded-For` hop is the real client address behind Render and the hub's Caddy has not been checked on a live deploy. A host that runs Coach behind a proxy must set `TRUST_PROXY=1`, or every client shares one rate-limit bucket.
- **Testnet only.** The network and mirror node are testnet.

## On-chain proof (Hedera testnet)

Re-checked on the mirror node on 7 Dec 2026.

**First paid call:** 6 Dec 2026, 21:56:22 UTC, made before the nonce hardening, so its memo is the plain `coach-x402 payment`.

- tx `0.0.11768477@1796594177.506864386` · [HashScan](https://hashscan.io/testnet/transaction/1796594182.209422104) · [mirror JSON](https://testnet.mirrornode.hedera.com/api/v1/transactions/0.0.11768477-1796594177-506864386)
- `SUCCESS`, 0.1 ℏ from the agent `0.0.11768477` to the Coach payee `0.0.11768485`, network fee 0.00199675 ℏ

```text
[1/4] GET http://localhost:4021/api/coach?q=how%20should%20I%20price%20my%20product%3F
[2/4] 402 Payment Required: 10000000 tinybar to 0.0.11768485 on hedera-testnet
[3/4] Paid: SUCCESS — tx 0.0.11768477@1796594177.506864386
[4/4] 200 OK — Coach: for "how should I price my product?" — pick one metric for this week, ...
X-PAYMENT-RESPONSE: {"settled":true,"network":"hedera-testnet","txId":"0.0.11768477-1796594177-506864386","paid":10000000}
```

**Through the hardened path:** four further paid calls on 7 Dec 2026 (10:56–11:08 UTC). Each carries a quote nonce in its memo (e.g. `coach-x402:1796641716.fc9c0123414985f4`) and is recorded as redeemed in the local server's replay file. Example: [`0.0.11768477-1796641710-960132341`](https://testnet.mirrornode.hedera.com/api/v1/transactions/0.0.11768477-1796641710-960132341). That mirror record is checked in as a test fixture, and the verifier is run against it.

Every transfer into the payee is public: [payee account on HashScan](https://hashscan.io/testnet/account/0.0.11768485). All five paid calls so far come from the team's own test agent.

## Run it

Requires Node 22+.

```bash
npm install
cp .env.example .env     # set HEDERA_PAYEE_ACCOUNT and NONCE_SECRET at least
npm test                 # 64 tests, stubbed mirror node, no network
npm start                # http://localhost:4021
```

```bash
curl -i "http://localhost:4021/api/coach?q=how%20do%20I%20price%20my%20product"   # → 402 + terms
```

To make a real paid call, add a testnet account from [portal.hedera.com](https://portal.hedera.com) to `.env` as `HEDERA_OPERATOR_ID` / `HEDERA_OPERATOR_KEY` (DER), then:

```bash
npm run setup-payee      # once: creates the account Coach is paid into; put it in .env
npm run agent -- "how should I price my product?"
```

The agent ([`agent.mjs`](agent.mjs)) reads the 402, refuses a price above its own cap (`MAX_PRICE_TINYBARS`, default 1 ℏ), pays with the quoted memo, signs the canonical tx id, and retries through mirror-node lag and rate limits.

### Configuration

| Variable | Default | |
|---|---|---|
| `HEDERA_PAYEE_ACCOUNT` | none (required) | Account Coach is paid into |
| `NONCE_SECRET` | random per boot (warns) | HMAC key for quote nonces, at least 16 chars; set it so quotes survive restarts |
| `PRICE_TINYBARS` | `10000000` | Price per call |
| `NONCE_TTL_S` / `MAX_PAYMENT_AGE_S` | `600` / `1800` | Quote lifetime (pay within it), and how long after consensus a payment can be redeemed |
| `USED_TXIDS_FILE` | `./data/used-txids.json` | Replay list |
| `PROOFS_PER_MIN` | `30` | Payment proofs per minute per IP |
| `TRUST_PROXY` | off | Behind a reverse proxy: rate-limit on the rightmost public `X-Forwarded-For` hop. A valid `X-Forwarded-Prefix` (e.g. `/coach-hedera`) is always reflected in the 402 `resource` |
| `TEAM_ACCOUNTS` | empty | Own test accounts, tagged on the feed and excluded from earnings |
| `GEMINI_API_KEY`, `GEMINI_MODEL`, `GEMINI_TIMEOUT_MS` | off, `gemini-2.5-flash`, `8000` | Real answers; template fallback |
| `HEDERA_MIRROR`, `PORT` | testnet mirror, `4021` | |

Any invalid value stops the server at boot with a list of every problem.

### Endpoints

| | |
|---|---|
| `GET /` | Landing page with a live 402 and an earnings feed (HTML), or a JSON index |
| `GET /api/coach?q=…` | The paid endpoint |
| `GET /api/feed` | Transfers into the payee from the mirror node, marked *served* only if this server redeemed them |
| `GET /healthz` | Liveness |

### Deploy

Coach is hosted inside kajota-hub, which vendors a pinned copy of this repo and serves it under `/coach-hedera`. The landing page uses relative URLs so that it works under that prefix. This restructured version has not been vendored or deployed yet: `npm start` now needs `src/` alongside `server.mjs`, and the hub must set `TRUST_PROXY=1`. [`render.yaml`](render.yaml) is an unused standalone Render blueprint, with an always-on instance, a persistent disk for the replay list and a generated `NONCE_SECRET`.

## Layout

```text
server.mjs            entry point: load config, start the server
src/config.mjs        every setting, validated at boot
src/payments.mjs      402 terms, quote nonces, payment verification
src/txid.mjs          transaction-id canonicalisation
src/replay-store.mjs  redeemed ids (persisted) and in-flight reservations
src/app.mjs           HTTP routes
src/coach.mjs         the paid answer (Gemini, template fallback)
src/feed.mjs          earnings feed cross-checked against redeemed ids
src/rate-limit.mjs    per-IP limit on payment proofs
agent.mjs             paying agent (Hedera SDK)
setup-payee.mjs       creates the payee account
test/                 node:test suites; fixtures/ holds a real mirror record
```

Feedback for the Hedera team is in [FEEDBACK.md](FEEDBACK.md). Planning and code were written with Claude Code (Anthropic) as a pair programmer.

![402 response](docs/screenshots/screenshot-1-402-response.png)
![Verified live against the mirror node](docs/screenshots/screenshot-3-verified-live.png)
