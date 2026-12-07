// HTTP surface. Everything external (mirror node, Gemini, clock) is injectable, so the tests run the
// real server with stubs and no network.
//
//   GET /             landing page (HTML) or a JSON index
//   GET /api/coach    402 + payment terms; with X-PAYMENT + X-PAYMENT-SIGNATURE (or X-PAYMENT-CLAIM), verify then answer
//   GET /api/feed     paid calls into the payee, cross-checked against redeemed ids
//   GET /books        public P&L page; GET /api/books, the same as JSON (see books.mjs for the rules)
//   GET /healthz      liveness
import http from "node:http";
import { readFileSync } from "node:fs";
import { NETWORK } from "./config.mjs";
import { coachAnswer } from "./coach.mjs";
import { createBooks } from "./books.mjs";
import { createFeed } from "./feed.mjs";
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

export function createApp(config, { fetch: fetchImpl = fetch, now = nowSec, log = console } = {}) {
  const store = createReplayStore(config.usedTxIdsFile, { log });
  const payments = createPayments({ config, store, fetch: fetchImpl, now });
  const feed = createFeed({ config, store, fetch: fetchImpl });
  const books = createBooks({ config, store, fetch: fetchImpl });
  const allowProof = createRateLimiter({ perMinute: config.proofsPerMinute });

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
    res.end(JSON.stringify(body, null, 2));
  };

  async function coach(req, res, url) {
    const txId = req.headers["x-payment"];
    // HEAD never redeems: a payment spent on a response with no body would be lost.
    if (!txId || req.method === "HEAD") return send(res, 402, payments.requirements(resourceOf(req, url)));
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
    if (!v.ok) return send(res, 402, { error: v.reason, code: v.code, retryable: v.retryable, ...payments.requirements(resourceOf(req, url)) });
    const answer = await coachAnswer(url.searchParams.get("q"), { ...config.gemini, fetch: fetchImpl, log });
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

  return { server, payments, store };
}
