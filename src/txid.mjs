// Hedera transaction ids.
//
// Canonical (mirror-node) form: 0.0.1234-1733500000-012345678 — no leading zeros in shard, realm,
// num or seconds; nanos zero-padded to exactly 9 digits. Wallets and the SDK print
// 0.0.1234@1733500000.012345678. Both are accepted and reduced to the canonical form.
//
// Canonicalising is a security property, not a nicety: the mirror node resolves leading-zero variants
// (0.0.01234-..., 00.0.1234-...) to the same transaction, so a replay guard keyed on the raw string
// would let one payment buy many calls.
const TX_ID = /^(\d{1,20})\.(\d{1,20})\.(\d{1,20})[@-](\d{1,20})[.-](\d{1,9})$/;

export function normaliseTxId(id) {
  const m = TX_ID.exec(String(id ?? "").trim());
  if (!m) return null;
  const int = (s) => BigInt(s).toString();
  return `${int(m[1])}.${int(m[2])}.${int(m[3])}-${int(m[4])}-${m[5].padStart(9, "0")}`;
}

// The account in a transaction id is the fee payer, which must have signed the transaction.
export const payerOf = (canonicalTxId) => canonicalTxId.split("-")[0];

export const hashscanTxUrl = (consensusTimestamp) => `https://hashscan.io/testnet/transaction/${consensusTimestamp}`;
