# Feedback for Hedera

- **Mirror node REST API is the best part for agent payments.** Verifying a payment needs only one unauthenticated GET, so a paid endpoint can run with no SDK and no keys. That is exactly what pay-per-call agents need.
- **Transaction id formats differ between tools.** Wallets and explorers show `0.0.x@seconds.nanos`; the mirror node path wants `0.0.x-seconds-nanos`. Every integrator has to write the same normaliser. Accepting both forms in the API (or a prominent note in the docs) would remove a common first-hour stumble.
- **Mirror node lag.** A freshly submitted transaction can return 404 for a few seconds. Documenting typical lag and a recommended retry policy would help builders give clients a clear "retry in N seconds" instead of a hard failure.
- **x402 on Hedera.** A documented, official x402 scheme for HBAR/HTS transfers (rather than each team inventing a "hedera-transfer" scheme) would let agents pay Hedera services interoperably.
