// Register Coach in the ERC-8004 IdentityRegistry on Hedera TESTNET, from Coach's own account (so Coach's EVM
// address owns its identity NFT). The agentURI is Coach's own registration file.
//
//   node --env-file=<coach secrets> scripts/register-identity.mjs              dry run
//   node --env-file=<coach secrets> scripts/register-identity.mjs --yes        submit (costs a little testnet HBAR)
//
// Needs HEDERA_PAYEE_ACCOUNT (Coach's account), COACH_ACCOUNT_KEY and PUBLIC_URL. Prints AGENT_ID to set on the host.
import { Client, ContractExecuteTransaction, ContractFunctionParameters, ContractId, Hbar, PrivateKey } from "@hashgraph/sdk";
import { parsePrivateKey } from "../src/wallet.mjs";

const REGISTRY = ContractId.fromString("0.0.7919997"); // 0x8004A818BFB912233c491871b3d84c89A494BD9e, IdentityRegistry
const { HEDERA_PAYEE_ACCOUNT: account, COACH_ACCOUNT_KEY: rawKey, PUBLIC_URL } = process.env;
const go = process.argv.includes("--yes");

if (!account || !rawKey || !PUBLIC_URL?.startsWith("https://")) {
  console.error("Need HEDERA_PAYEE_ACCOUNT, COACH_ACCOUNT_KEY and an https PUBLIC_URL in the env.");
  process.exit(1);
}
const agentURI = `${PUBLIC_URL.replace(/\/+$/, "")}/.well-known/agent-registration.json`;

// The registration file must be live before it goes on-chain.
const probe = await fetch(agentURI).catch((e) => ({ ok: false, status: e.message }));
if (!probe.ok) { console.error(`${agentURI} is not reachable (${probe.status}); deploy first.`); process.exit(1); }
const file = await probe.json();
if (file.type !== "https://eips.ethereum.org/EIPS/eip-8004#registration-v1") { console.error("That URL does not serve a registration-v1 file."); process.exit(1); }

console.log(`TESTNET. ${account} will call register("${agentURI}") on IdentityRegistry ${REGISTRY}.`);
if (!go) { console.log("Dry run: nothing submitted. Re-run with --yes."); process.exit(0); }

const client = Client.forTestnet().setOperator(account, PrivateKey.fromStringDer(parsePrivateKey(rawKey).toStringDer()));
const tx = await new ContractExecuteTransaction().setContractId(REGISTRY).setGas(600_000).setMaxTransactionFee(new Hbar(5))
  .setFunction("register", new ContractFunctionParameters().addString(agentURI)).execute(client);
const record = await tx.getRecord(client);
const agentId = record.contractFunctionResult.getUint256(0).toString();
console.log(`Registered: AGENT_ID=${agentId}`);
console.log(`Transaction: https://hashscan.io/testnet/transaction/${record.consensusTimestamp.toString()}`);
console.log("Set AGENT_ID on the host so the registration file and the 402 terms name it.");
client.close();
