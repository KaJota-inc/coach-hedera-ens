# Coach x402 on Hedera

A pay-per-call AI coaching endpoint where an agent pays per request in HBAR on **Hedera testnet**, using the x402 "HTTP 402 Payment Required" pattern.

Built from scratch for **ETHGlobal Agentic Markets** (Dec 2026).

**Demo video:** https://youtu.be/zUAZzEKEctE

![How a paid call works](docs/screenshots/screenshot-2-how-it-works.png)

## How it works

1. A client (human or agent) calls `GET /api/coach?q=...`.
2. The server answers **402 Payment Required** with machine-readable payment requirements: network `hedera-testnet`, asset HBAR, price, and the `payTo` account.
3. The client sends the HBAR transfer on Hedera testnet and retries with header `X-PAYMENT: <transaction id>`.
4. The server verifies the payment against the **public Hedera mirror node** (`/api/v1/transactions/{id}`): result must be `SUCCESS`, and the transfer to `payTo` must cover the price. Each transaction id buys exactly one call (replay guard).
5. On success it returns the answer plus an `X-PAYMENT-RESPONSE` header with the settlement details.

No facilitator, no private keys on the server, no dependencies: the mirror node is the source of truth.

## Run

```bash
HEDERA_PAYEE_ACCOUNT=0.0.xxxxx node server.mjs
curl -i "http://localhost:4021/api/coach?q=how%20do%20I%20price%20my%20product"   # → 402 + requirements
curl -i -H "X-PAYMENT: 0.0.yyyy@1733500000.123456789" "http://localhost:4021/api/coach?q=..."
npm test        # unit checks with a stubbed mirror node
```

Requires Node 18+ (built-in `fetch`).

## Paying agent (post-submission branch)

`agent.mjs` is an autonomous client: it asks Coach a question, receives the 402, checks the price against its own spend cap, pays in HBAR on Hedera testnet with the Hedera SDK, then retries with the transaction id (waiting out mirror-node lag) and prints the answer plus a HashScan link.

```bash
cp .env.example .env              # add your testnet account from portal.hedera.com
npm install
npm run setup-payee               # creates the account Coach is paid into; add it to .env
npm start                         # terminal 1: the Coach server
npm run agent -- "how should I price my product?"   # terminal 2: the paying agent
```

The server itself stays dependency-free; only the agent uses `@hashgraph/sdk`.

## Status — honest scope

This is a minimal submission built in the final hour of the event. Working: the 402 handshake, transaction-id parsing, mirror-node verification logic, replay guard, and unit tests with a stubbed mirror node. Not yet done: an end-to-end paid call recorded on testnet, an autonomous paying-agent client, and the planned ENS name (`coach.kajota.eth`) for agent discovery.

## AI tools disclosure

Planning and code were written with Claude Code (Anthropic) as a pair programmer.

## Screenshots

![402 response](docs/screenshots/screenshot-1-402-response.png)
![Verified live against the mirror node](docs/screenshots/screenshot-3-verified-live.png)
