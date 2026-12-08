// One-time setup for Coach v2 (TESTNET ONLY): Coach's own account, whose key it spends with, and the HCS
// topic its ledger is published to.
//
//   node --env-file=.env scripts/setup-coach.mjs              dry run: says what it would do, submits nothing
//   node --env-file=.env scripts/setup-coach.mjs --yes 10     create the account funded with 10 HBAR from the operator
//
// The new private key is written ONLY to a 0600 file outside the repo (default ~/.config/coach-hedera/coach.env)
// and is never printed. Copy its lines into the host's secret env. The script refuses to overwrite that file:
// the v1 payee's key was lost by a setup script that neither saved nor printed it, so this one saves it first.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { AccountCreateTransaction, Client, Hbar, PrivateKey, TopicCreateTransaction } from "@hashgraph/sdk";

const args = process.argv.slice(2);
const go = args.includes("--yes");
const hbar = Number(args.find((a) => /^\d+$/.test(a)) ?? 10);
const out = process.env.COACH_SECRETS_FILE || join(homedir(), ".config", "coach-hedera", "coach.env");
const { HEDERA_OPERATOR_ID, HEDERA_OPERATOR_KEY } = process.env;

if (!HEDERA_OPERATOR_ID || !HEDERA_OPERATOR_KEY) { console.error("Missing HEDERA_OPERATOR_ID / HEDERA_OPERATOR_KEY (testnet operator) in the env."); process.exit(1); }
if (!(hbar >= 2 && hbar <= 50)) { console.error("Initial balance must be 2–50 testnet HBAR."); process.exit(1); }
if (existsSync(out)) { console.error(`${out} already exists; refusing to overwrite a key. Move it away first if you really mean a new account.`); process.exit(1); }

// Check the operator can pay BEFORE a key is saved: a failed create used to leave a key for no account behind.
const mirror = process.env.HEDERA_MIRROR || "https://testnet.mirrornode.hedera.com";
const opBalance = await fetch(`${mirror}/api/v1/accounts/${HEDERA_OPERATOR_ID}?transactions=false`).then((r) => r.json()).then((a) => a.balance?.balance).catch(() => null);
if (!Number.isSafeInteger(opBalance)) { console.error("Could not read the operator's balance from the mirror node; try again."); process.exit(1); }
const needTinybar = hbar * 1e8 + 1.5e8; // the initial balance plus the alias account-create fee (~1.03 HBAR measured 8 Dec 2026) and headroom
if (opBalance < needTinybar) {
  console.error(`Operator ${HEDERA_OPERATOR_ID} holds ${(opBalance / 1e8).toFixed(2)} HBAR; funding ${hbar} needs about ${needTinybar / 1e8}. Top it up from the testnet faucet, or fund less.`);
  process.exit(1);
}
console.log(`Network: Hedera TESTNET. Operator ${HEDERA_OPERATOR_ID} (${(opBalance / 1e8).toFixed(2)} HBAR) will fund a new Coach account with ${hbar} HBAR.`);
console.log("Coach will then create its ledger topic (submit key = Coach's key), paying ~0.41 HBAR itself (measured 8 Dec 2026), so the cost shows in its books.");
console.log(`The key goes to ${out} (mode 0600) and is never printed.`);
if (!go) { console.log("\nDry run: nothing submitted. Re-run with --yes to do it."); process.exit(0); }

const operator = Client.forTestnet().setOperator(HEDERA_OPERATOR_ID, HEDERA_OPERATOR_KEY);
const key = PrivateKey.generateECDSA();

// Save first, so a crash after account creation cannot lose the key.
mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
writeFileSync(out, `# Coach v2 testnet secrets, created ${new Date().toISOString()}. Never commit.\nCOACH_ACCOUNT_KEY=${key.toStringDer()}\n`, { mode: 0o600 });

const created = await (await new AccountCreateTransaction().setECDSAKeyWithAlias(key).setInitialBalance(new Hbar(hbar))
  .setAccountMemo("Coach x402 agent (testnet)").execute(operator)).getReceipt(operator);
const account = created.accountId.toString();
writeFileSync(out, `HEDERA_PAYEE_ACCOUNT=${account}\n`, { flag: "a" });
console.log(`Coach account: ${account}  https://hashscan.io/testnet/account/${account}`);

const coach = Client.forTestnet().setOperator(account, key);
const topic = await (await new TopicCreateTransaction().setSubmitKey(key.publicKey).setTopicMemo(`coach-x402 ledger v1 (${account})`)
  .execute(coach)).getReceipt(coach);
const topicId = topic.topicId.toString();
writeFileSync(out, `LEDGER_TOPIC_ID=${topicId}\n`, { flag: "a" });
console.log(`Ledger topic:  ${topicId}  https://hashscan.io/testnet/topic/${topicId}`);
console.log(`\nSecrets and ids appended to ${out}. Put COACH_ACCOUNT_KEY in the host's secret env only.`);
operator.close();
coach.close();
