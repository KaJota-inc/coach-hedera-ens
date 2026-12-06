// One-time setup: create a separate testnet account for the Coach server to be paid into.
// The payee must differ from the paying agent: a self-transfer nets to zero.
// Run: node --env-file=.env setup-payee.mjs
import { Client, AccountCreateTransaction, PrivateKey, Hbar } from "@hashgraph/sdk";

const { HEDERA_OPERATOR_ID, HEDERA_OPERATOR_KEY } = process.env;
if (!HEDERA_OPERATOR_ID || !HEDERA_OPERATOR_KEY) {
  console.error("Missing HEDERA_OPERATOR_ID / HEDERA_OPERATOR_KEY in .env (see .env.example).");
  process.exit(1);
}

const client = Client.forTestnet().setOperator(HEDERA_OPERATOR_ID, HEDERA_OPERATOR_KEY);
const payeeKey = PrivateKey.generateECDSA();
const tx = await new AccountCreateTransaction()
  .setKey(payeeKey.publicKey)
  .setInitialBalance(new Hbar(1))
  .execute(client);
const receipt = await tx.getReceipt(client);
console.log(`Payee account created: ${receipt.accountId}`);
console.log(`Add this line to .env:\nHEDERA_PAYEE_ACCOUNT=${receipt.accountId}`);
console.log("(The payee's private key is not needed to receive payments and is not saved.)");
client.close();
