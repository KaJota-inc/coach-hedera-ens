# Coach x402 on Hedera

A pay-per-call AI coaching endpoint where an agent pays per request in HBAR on **Hedera testnet**, using the x402 "HTTP 402 Payment Required" pattern.

Built from scratch for **ETHGlobal Agentic Markets** (Dec 2026).

**Demo video:** https://youtu.be/zUAZzEKEctE

![How a paid call works](docs/screenshots/screenshot-2-how-it-works.png)

## How it works

1. A client (human or agent) calls `GET /api/coach?q=...`.
2. The server answers **402 Payment Required** with machine-readable payment requirements: network `hedera-testnet`, asset HBAR, price, the `payTo` account, and a signed, 10-minute **quote nonce** to put in the transaction memo.
3. The client sends the HBAR transfer on Hedera testnet with memo `coach-x402:<nonce>`, then retries with `X-PAYMENT: <transaction id>` and `X-PAYMENT-SIGNATURE: <the payer key's signature over that id>`.
4. The server verifies against the **public Hedera mirror node**: result `SUCCESS`, memo carries a nonce this server issued and that hasn't expired, consensus time within 10 minutes, the transfer to `payTo` covers the price, and the signature matches the paying account's on-chain key. Each transaction id buys exactly one call.
5. On success it returns the answer plus an `X-PAYMENT-RESPONSE` header with the settlement details.

No facilitator and no private keys on the server: the mirror node is the source of truth. (The server uses `@hashgraph/sdk` only to verify signatures.)

### Payment integrity (post-submission hardening)

| Attack | Defence | Live testnet result |
|---|---|---|
| Front-running: someone sees your tx id on-chain and redeems it first | Redeemer must sign the tx id with the payer's key; the signature never goes on-chain | No signature → 402; attacker's own key → 402 "payer signature does not match". The signature is checked before the id is reserved, so an attacker cannot block the real payer. |
| Concurrent replay of one tx id | Id reserved synchronously before the mirror lookup | 3 simultaneous redemptions → `200, 402, 402` |
| Replay after a restart | Redeemed ids persisted to `data/used-txids.json` | Restarted server → 402 "payment already used" |
| Old or unrelated payments to the payee | Memo must carry an unexpired, HMAC-signed quote nonce; consensus time ≤ 10 min old | Pre-hardening tx → 402 "memo does not carry a Coach nonce" |

`npm test` runs 21 stubbed checks (including an attacker-in-flight case and an unwritable replay file); each guard was removed in turn to confirm a test fails without it.

## Run

```bash
HEDERA_PAYEE_ACCOUNT=0.0.xxxxx node server.mjs
curl -i "http://localhost:4021/api/coach?q=how%20do%20I%20price%20my%20product"   # → 402 + requirements
npm test        # unit checks with a stubbed mirror node
# paying and redeeming needs a signature from the payer's key: use the agent below
```

Requires Node 22+, and `npm install`. Set `NONCE_SECRET` (see `.env.example`) so quotes survive restarts.

## Paying agent (post-submission branch)

`agent.mjs` is an autonomous client: it asks Coach a question, receives the 402, checks the price against its own spend cap, pays in HBAR on Hedera testnet with the Hedera SDK, then retries with the transaction id (waiting out mirror-node lag) and prints the answer plus a HashScan link.

```bash
cp .env.example .env              # add your testnet account from portal.hedera.com
npm install
npm run setup-payee               # creates the account Coach is paid into; add it to .env
npm start                         # terminal 1: the Coach server
npm run agent -- "how should I price my product?"   # terminal 2: the paying agent
```


### First real paid call (Hedera testnet, 6 Dec 2026)

```text
[1/4] GET http://localhost:4021/api/coach?q=how%20should%20I%20price%20my%20product%3F
[2/4] 402 Payment Required: 10000000 tinybar to 0.0.11768485 on hedera-testnet
[3/4] Paid: SUCCESS — tx 0.0.11768477@1796594177.506864386
[4/4] 200 OK — Coach: for "how should I price my product?" — pick one metric for this week, ...
X-PAYMENT-RESPONSE: {"settled":true,"network":"hedera-testnet","txId":"0.0.11768477-1796594177-506864386","paid":10000000}
```

- On HashScan: [0.0.11768477@1796594177.506864386](https://hashscan.io/testnet/transaction/1796594182.209422104): `SUCCESS`, 0.1 ℏ from the agent (0.0.11768477) to Coach (0.0.11768485), memo `coach-x402 payment`, network fee 0.00199675 ℏ (≈ $0.0001).
- Replay check: resending the same transaction id returns `402 {"error":"payment already used"}`.

## Status — honest scope

The submission (branch `main`) was a minimal build from the final hour of the event: the 402 handshake, transaction-id parsing, mirror-node verification logic, replay guard, and unit tests with a stubbed mirror node.

Added after submission on this branch: the autonomous paying agent and a real end-to-end paid call on Hedera testnet (above). Still not done: a public deployment (the server runs locally) and the planned ENS name (`coach.kajota.eth`) for agent discovery.

## AI tools disclosure

Planning and code were written with Claude Code (Anthropic) as a pair programmer.

## Screenshots

![402 response](docs/screenshots/screenshot-1-402-response.png)
![Verified live against the mirror node](docs/screenshots/screenshot-3-verified-live.png)
