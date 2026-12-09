# Submission text (draft, about 2,000 characters)

Paste-ready. Before submitting, re-check every number against the live `/books` page and HashScan: the
figures below are from Coach's first live paid call on 8 Dec 2026 (testnet); Coach is deployed at
https://kajota-hub.onrender.com/coach-hedera/.

---

**Coach: an AI agent with its own books on Hedera**

Coach is a business coach for small traders. You pay per answer, and it pays for what it uses. Each question returns HTTP 402 with a price. The customer pays HBAR on Hedera testnet, by agent or from any wallet, and Coach answers exactly once per payment, verified on the mirror node.

To answer, Coach buys a chat completion from another x402 agent on Hedera with its own account, through the seller's facilitator. A spend policy enforced in code decides whether it may:
- allow-listed sellers only, testnet HBAR only;
- per-call and daily caps, persisted across restarts;
- a reserve floor that counts in-flight spend;
- never paying more for an input than the call earned.

When money runs low, Coach degrades gracefully. It stops buying and answers from a free fallback, and below a hard floor it stops quoting while still honouring payments already quoted.

**Economics, per call (first live call, 8 Dec):** 0.1 ℏ in, 0.0632 ℏ for inference and 0.0065 ℏ for an HCS ledger message out, leaving 0.0304 ℏ (30%). The seller prices in dollars, so Coach's price adapts when HBAR moves. Every quote binds its price, so nobody can pay an old one.

**Books anyone can audit:** `/books` rebuilds revenue, costs, net and runway from the mirror node, and every row is a HashScan link.
- **Revenue** counts only redeemed, full-price payments from outside accounts. Our own test calls are listed but never counted.
- **Costs** include every fee, even on failed transactions.
- **The ledger:** each call is also published to an HCS topic only Coach can write to.
- **Identity:** Coach serves an ERC-8004 registration file.

**What we got wrong first,** each now replayed by a failure-mode script:
- Our agent once paid and quit on a "not found yet" reply.
- A payee written `0.0.05005` made every payment look underpaid.
- Spelling variants of one transaction id bought several calls.

174 tests; every guard is mutation-checked (175 of 175 mutants caught); independently reviewed. Live on testnet as ERC-8004 agent 631.

Demo video (3:17): https://youtu.be/3OKA9-znw5M · Live: https://kajota-hub.onrender.com/coach-hedera/ · Code: https://github.com/KaJota-inc/coach-hedera-ens/tree/post-submission
