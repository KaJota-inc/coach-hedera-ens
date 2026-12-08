// HTTP surface. Everything external (mirror node, Gemini, clock) is injectable, so the tests run the
// real server with stubs and no network.
//
//   GET /             landing page (HTML) or a JSON index
//   GET /api/coach    402 + payment terms; with X-PAYMENT + X-PAYMENT-SIGNATURE (or X-PAYMENT-CLAIM), verify then answer
//   GET /api/feed     paid calls into the payee, cross-checked against redeemed ids
//   GET /books        public P&L page; GET /api/books, the same as JSON (see books.mjs for the rules)
//   GET /api/status   mode (active / frugal / shutdown), current price, balance, today's spend
//   GET /.well-known/agent-registration.json   ERC-8004 registration file (the agentURI)
//   GET /healthz      liveness
import http from "node:http";
import { readFileSync } from "node:fs";
import { ERC8004_REGISTRY, NETWORK } from "./config.mjs";
import { coachAnswer } from "./coach.mjs";
import { createBooks } from "./books.mjs";
import { coalesced } from "./coalesce.mjs";
import { createFeed } from "./feed.mjs";
import { createInputBuyer } from "./inputs.mjs";
import { adaptivePrice, createSpendPolicy } from "./spend-policy.mjs";
import { createPayments, nowSec } from "./payments.mjs";
import { clientIp, createRateLimiter } from "./rate-limit.mjs";
import { createReplayStore } from "./replay-store.mjs";

const LANDING = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const BOOKS_PAGE = readFileSync(new URL("../public/books.html", import.meta.url), "utf8");
// Mounted under a path by a reverse proxy (kajota-hub serves Coach at /coach-hedera), the 402 `resource`
// should carry that prefix. Validated so the header cannot inject anything; it is informational only,
// since a payment is never bound to the resource string.
const PREFIX = /^\/[\w-]{1,40}$/;
const resourceOf = (req, url) => {
  const prefix = req.headers["x-forwarded-prefix"];
  return (PREFIX.test(prefix ?? "") ? prefix : "") + url.pathname;
};

// `scheme` is Coach's x402 signing scheme (wallet.mjs); without one Coach never spends and answers from its fallback.
// `ledger` (ledger.mjs) publishes one HCS message per paid call; optional.
export function createApp(config, { fetch: fetchImpl = fetch, now = nowSec, log = console, scheme = null, ledger = null } = {}) {
  const store = createReplayStore(config.usedTxIdsFile, { log });
  const payments = createPayments({ config, store, fetch: fetchImpl, now });
  const feed = createFeed({ config, store, fetch: fetchImpl });
  const books = createBooks({ config, store, fetch: fetchImpl });
  const allowProof = createRateLimiter({ perMinute: config.proofsPerMinute });
  const sp = config.spend;
  const policy = createSpendPolicy({
    network: sp.x402Network, allowedPayTo: config.inputSellers, selfAccount: config.payee, maxPerCallTinybar: sp.maxPerCallTinybar,
    dailyCapTinybar: sp.dailyCapTinybar, reserveFloorTinybar: sp.reserveFloorTinybar, shutdownFloorTinybar: sp.shutdownFloorTinybar,
    overheadTinybar: sp.overheadTinybar, paused: sp.paused, stateFile: sp.stateFile, now: () => now() * 1000, log,
  });
  const balance = coalesced(async () => {
    const r = await fetchImpl(`${config.mirrorUrl}/api/v1/accounts/${config.payee}?transactions=false`);
    if (!r.ok) throw new Error(`mirror node error ${r.status}`);
    const b = (await r.json())?.balance?.balance;
    if (!Number.isSafeInteger(b)) throw new Error("mirror node returned no balance");
    return b;
  }, { ttlMs: 15_000, now: () => now() * 1000 });
  const balanceOrNaN = () => balance().catch(() => NaN);
  const buy = scheme ? createInputBuyer({
    url: sp.inputUrl, model: sp.inputModel, network: sp.x402Network, scheme, policy, balance, fetch: fetchImpl, log,
  }) : null;
  // Where Coach stands right now. Without a key it can never buy, so "active" would overclaim: it is frugal.
  async function standing() {
    const bal = await balanceOrNaN();
    const m = policy.mode(bal);
    const state = !buy && m.mode === "active" ? { mode: "frugal", reason: "no spending key configured" } : m;
    const quote = state.mode === "active"
      ? adaptivePrice({ floorTinybar: config.priceTinybar, maxTinybar: sp.priceMaxTinybar, inputCostTinybar: policy.lastInputCost(),
        overheadTinybar: sp.overheadTinybar, marginBps: sp.marginBps })
      : config.priceTinybar;
    return { ...state, priceTinybar: quote, balanceTinybar: Number.isFinite(bal) ? bal : null };
  }

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers });
    res.end(JSON.stringify(body, null, 2));
  };

  async function coach(req, res, url) {
    const txId = req.headers["x-payment"];
    // HEAD never redeems: a payment spent on a response with no body would be lost.
    if (!txId || req.method === "HEAD") {
      const s = await standing();
      // Graceful shutdown: stop taking new money rather than take it and serve badly. A payment already
      // quoted is still redeemed below.
      if (s.mode === "shutdown") return send(res, 503, { error: `Coach is paused: ${s.reason}`, paused: true, retryable: true, books: "/books" }, { "retry-after": "3600" });
      return send(res, 402, payments.requirements(resourceOf(req, url), { quote: s.priceTinybar }));
    }
    if (!allowProof(clientIp(req, config.trustProxy), now())) {
      return send(res, 429, { error: `too many payment proofs; limit ${config.proofsPerMinute}/min per IP`, retryable: true }, { "retry-after": "60" });
    }
    let v;
    try {
      v = await payments.verify({ txId, signature: req.headers["x-payment-signature"], claim: req.headers["x-payment-claim"] });
    } catch (e) {
      log.error(`verification error: ${e.message}`);
      return send(res, 502, { error: "could not reach the Hedera mirror node to verify the payment; retry", retryable: true });
    }
    if (!v.ok) {
      const s = await standing();
      return send(res, 402, { error: v.reason, code: v.code, retryable: v.retryable, ...payments.requirements(resourceOf(req, url), { quote: s.priceTinybar }) });
    }
    const question = url.searchParams.get("q");
    let answer = null;
    const before = await standing(); // one read per call: balance is coalesced, and this is also the ledger's check
    if (buy && before.mode === "active") {
      const bought = await buy(String(question ?? "").slice(0, 500).trim() || "How do I grow my small shop?", { revenueTinybar: v.paid });
      if (bought.ok) answer = { answer: bought.answer, source: `x402:${bought.model}`, input: bought.purchase };
      else log.warn(`input not bought (${bought.reason}); answering from the fallback`);
    }
    answer ??= await coachAnswer(question, { ...config.gemini, fetch: fetchImpl, log });
    // Below the hard floor, stop paying ledger fees too. Only the balance decides this: an operator pause stops
    // new quotes but must not silently drop the record of a call Coach still serves. An unknown balance records.
    // (A purchase cannot cross the floor: buying needs balance >= reserve + per-call cap, and reserve > hard floor.)
    const low = before.balanceTinybar !== null && before.balanceTinybar < sp.shutdownFloorTinybar;
    const team = config.teamAccounts.includes(v.payer) || (v.debited ?? []).some((a) => config.teamAccounts.includes(a)); // as books and feed
    if (!low) ledger?.record({
      type: "call", at: new Date(now() * 1000).toISOString(), price: v.price, source: answer.source,
      revenue: { tx: v.txId, payer: v.payer, tinybar: v.paid, team },
      input: answer.input ? { tx: answer.input.txId, tinybar: answer.input.tinybar, seller: answer.input.seller } : null,
    });
    return send(res, 200, answer, {
      "x-payment-response": JSON.stringify({ settled: true, network: NETWORK, txId: v.txId, paid: v.paid }),
    });
  }

  const server = http.createServer(async (req, res) => {
    try {
      // A fixed base: the Host header is client-controlled, and a malformed one must not throw.
      const url = new URL(req.url, "http://localhost");
      if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "use GET" }, { allow: "GET, HEAD" });
      switch (url.pathname) {
        case "/":
          if ((req.headers.accept ?? "").includes("text/html")) {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            return res.end(LANDING);
          }
          return send(res, 200, {
            name: "Coach x402 on Hedera", paid: "/api/coach?q=...", feed: "/api/feed", books: "/api/books",
            price: `${config.priceTinybar} tinybar`, payTo: config.payee, network: NETWORK,
          });
        case "/healthz":
          return send(res, 200, { ok: true });
        case "/.well-known/agent-registration.json":
          return send(res, 200, registrationFile(config), { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" });
        case "/api/status":
          return send(res, 200, { ...(await standing()), spend: policy.status(), ledger: ledger?.status() ?? null, floorPriceTinybar: config.priceTinybar,
            sellers: config.inputSellers, network: NETWORK, payTo: config.payee }, { "cache-control": "no-store" });
        case "/api/feed":
          try {
            return send(res, 200, await feed(), { "cache-control": "public, max-age=10" });
          } catch (e) {
            return send(res, 502, { error: e.message });
          }
        case "/books":
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          return res.end(BOOKS_PAGE);
        case "/api/books":
          try {
            return send(res, 200, await books(), { "cache-control": "public, max-age=30" });
          } catch (e) {
            return send(res, 502, { error: e.message });
          }
        case "/api/coach":
          return await coach(req, res, url);
        default:
          return send(res, 404, { error: "not found" });
      }
    } catch (e) {
      log.error(`unhandled error on ${req.method} ${req.url}: ${e.stack ?? e.message}`);
      if (!res.headersSent) send(res, 500, { error: "internal error" });
      else res.destroy();
    }
  });

  return { server, payments, store, policy };
}

// ERC-8004 registration file (registration-v1). Served by Coach itself, so the on-chain agentURI points at a
// document that always matches the running agent.
export function registrationFile(config) {
  const base = config.publicUrl ?? "";
  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "Coach",
    description: "A pay-per-call business coach for small traders. Pay testnet HBAR per answer via an x402-style " +
      "402 quote on Hedera; Coach buys its own inference from another x402 agent, publishes every call to an HCS " +
      "ledger, and keeps public books where every row is a HashScan link.",
    services: [
      { name: "web", endpoint: `${base}/` },
      { name: "x402", endpoint: `${base}/api/coach`, version: "hedera-transfer/1" },
      { name: "books", endpoint: `${base}/books` },
      { name: "hedera-account", endpoint: `hedera:testnet:${config.payee}` },
      ...(config.ledgerTopicId ? [{ name: "hcs-ledger", endpoint: `hedera:testnet:${config.ledgerTopicId}` }] : []),
    ],
    x402Support: true,
    active: !config.spend.paused,
    registrations: config.agentId ? [{ agentId: config.agentId, agentRegistry: ERC8004_REGISTRY }] : [],
    supportedTrust: ["reputation"],
  };
}
