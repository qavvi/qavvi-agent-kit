# Inspect a Solana typed signature offline

Wallet and SDK developers can check who signed a Solana v2 transaction, which scheme the fee payer used and exactly which bytes the signatures cover. The inspector runs locally in a browser or Node. It takes signed transaction bytes and has no RPC, wallet, signing or broadcast interface.

The Solana Foundation [merged SIMD-0759](https://github.com/solana-foundation/solana-improvement-documents/pull/759) on December 17, 2026. [Edgenet](https://edgenet.solana.com/) runs the new format on a separate test cluster. Check [Solana's activation status](https://solana.com/upgrades/post-quantum-transaction-signing) before relying on support elsewhere. The [v1 devnet swap](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/pq-swaps.md) uses an Ed25519 fee payer and a program that verifies the trade authorization. The ML-DSA-65 signature on a Capsule review authenticates the review separately.

## Compare JavaScript and Rust

[Replay 36 signed transactions](https://github.com/qavvi/qavvi-agent-kit/tree/main/tests/interop/solana-kit) with Capsules, Solana Kit and Solana Pay Kit. The fixtures include an Ed25519 sender and an ML-DSA-44 fee payer. You can reproduce the partial and fully signed bytes from [our Pay Kit test submission](https://github.com/solana-foundation/pay-kit/pull/449) without a wallet or RPC connection.

## Run a test

From an Agent Kit checkout with dependencies installed, run the example on Node 22.13 or newer.

```sh
node examples/solana/typed-signers.mjs
```

The example creates a throwaway ML-DSA-44 key pair, uses a placeholder lifetime and signs a synthetic one-lamport transfer. It verifies the original and then changes the amount while keeping the signature. Expect `signaturesVerified: true`, `changedAmountRejected: true` and `broadcastSupported: false`. Nothing is sent or saved.

To test your own signed fixture, pipe one raw binary v2 transaction of at most 8,192 bytes. Never supply a seed or private key.

```sh
node examples/solana/typed-signers.mjs --stdin < signed-fixture.bin
```

The CLI exits with code 1 on failure. On success it prints a short JSON summary without addresses, keys, signatures or instruction data. Keep fixtures private. Signed messages can still reveal account addresses, amounts and other details.

## Check a public Edgenet sample

The following optional test in an Agent Kit checkout reads an existing transaction from finalized slot `544769`. It pins the cluster genesis and the transaction's SHA-256 digest, verifies the ML-DSA-44 signature locally and checks the RPC record for a successful transaction with a 5,000 lamport fee and matching payer debit.

```sh
QAVVI_TEST_EDGENET_SIGNER=1 node --test tests/capsule-typed-signers.test.mjs
```

The test reads public data and never submits a transaction. The sample was produced independently of Qavvi. The RPC supplies the execution record and finality. If the cluster resets or the block is pruned, the test fails instead of picking another transaction.

## Check a fixture in your app

Import from `@qavvi/capsules/typed-signers` in the standalone SDK or `qavvi-agent-kit/solana/typed-signers` in the Agent Kit.

```js
import { deriveMlDsa44Address, inspectTypedTransaction } from "@qavvi/capsules/typed-signers";

export function checkFixture(signedBytes, expectedPayerPublicKey) {
  const expected = deriveMlDsa44Address(expectedPayerPublicKey);
  const result = inspectTypedTransaction(signedBytes);
  if (result.feePayer.address !== expected.address || !result.allMlDsa44) {
    throw new Error("Expected the canonical fee payer and only ML-DSA-44 signers.");
  }
  return result.messageSha256;
}
```

Pass a 1,312-byte ML-DSA-44 public key from an independent source. The default address uses the highest valid off-curve bump. Pass a bump as the second argument to check a particular derivation. The inspector accepts a valid alternate bump when its address matches and reports `canonical: false`.

`inspectTypedTransaction` throws for malformed framing, unknown schemes, mismatched signer addresses, failed signatures or trailing bytes. It accepts mixed signers. Check `signers` for the scheme of each required signer, including the fee payer. `allMlDsa44` describes only those signatures.

The inspector does not interpret program behavior, check account state, validate the lifetime on a cluster or confirm settlement. Compare the local `messageSha256` digest against independently expected bytes. Keep it separate from transaction IDs, which depend on the [transaction ID and entry commitment discussion](https://github.com/solana-foundation/solana-improvement-documents/discussions/763).

## Pinned format

- [SIMD-0759 at 74c5098](https://github.com/solana-foundation/solana-improvement-documents/blob/74c50984158b8fd7271cd4af95e274aa9b0e96e7/proposals/0759-typed-transaction-signers.md) specifies version byte `0x82` and a typed entry for each required signer. Scheme `0x00` uses Ed25519. This inspector restricts Ed25519 public keys and signature points to canonical, non-identity prime-order points. Scheme `0x01` includes a bump byte, a 1,312-byte public key and a 2,420-byte ML-DSA-44 signature.
- ML-DSA-44 uses [FIPS 204](https://csrc.nist.gov/pubs/fips/204/final) over the full message with each signer's own raw 32-byte address as the signing context. Decode the address from base58 before passing it to the signature library. Signatures created with the earlier draft's empty context fail verification.
- [SIMD-0385 at 1974773](https://github.com/solana-foundation/solana-improvement-documents/blob/1974773ff2279699b534e41934248c40a1413bfa/proposals/0385-transaction-v1.md) supplies the message layout. The parser reads all instruction headers before their payloads. Every signature covers the message from its version byte through the last payload byte. The inspector checks selected structural limits and does not emulate a validator.

The SDK exposes both revision pins in `SIMD_0759` and each successful result. `SIMD_0759_PREVIEW` remains an alias for existing clients. The flags `previewOnly` and `broadcastSupported` describe this offline inspector. They do not indicate whether a given cluster accepts the format.
