// Coach's own key, turned into the x402 Hedera signing scheme it buys inputs with. The key comes only from
// the COACH_ACCOUNT_KEY secret (never git, never logs); a key that does not parse stops the server at boot.
import { ExactHederaScheme, PrivateKey, createClientHederaSigner } from "@x402/hedera";

export function parsePrivateKey(raw) {
  const s = String(raw).trim().replace(/^0x/i, "");
  if (/^30[0-9a-f]+$/i.test(s) && s.length > 64) return PrivateKey.fromStringDer(s); // DER-encoded (portal format)
  if (/^[0-9a-f]{64}$/i.test(s)) return PrivateKey.fromStringECDSA(s);                // raw 32-byte hex: ECDSA
  throw new Error("COACH_ACCOUNT_KEY must be a DER-encoded or 64-hex ECDSA private key"); // the value is never echoed
}

export function createCoachScheme({ account, key, network }) {
  const signer = createClientHederaSigner(account, parsePrivateKey(key), { network });
  return new ExactHederaScheme(signer);
}
