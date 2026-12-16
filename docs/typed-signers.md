# Inspect a Solana typed signature offline

Wallet and SDK developers can check whether an experimental transaction uses the right signer address and exactly which bytes its signatures cover. The inspector runs locally in a browser or Node. It takes public transaction bytes and has no RPC, wallet, signing or broadcast interface.

**Offline preview only.** [SIMD-0759](https://github.com/solana-foundation/solana-improvement-documents/pull/759) is at the Idea stage in the revision tested here. Do not send assets to preview addresses. Qavvi's live swap flow still requires an Ed25519 wallet signature. The ML-DSA-65 signature on a Capsule review authenticates the review separately.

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

- [SIMD-0759 at 7058bab](https://github.com/blueshift-gg/solana-improvement-documents/blob/7058bab1f6cdce3dd1e33a7f7b1e9e3175daa7d5/proposals/0759-typed-transaction-signers.md) specifies version byte `0x82` and a typed entry for each required signer. Scheme `0x00` uses Ed25519. This inspector restricts Ed25519 public keys and signature points to canonical, non-identity prime-order points. Scheme `0x01` includes a bump byte, a 1,312-byte public key and a 2,420-byte ML-DSA-44 signature. Verification uses [FIPS 204](https://csrc.nist.gov/pubs/fips/204/final) with an empty context and no prehash.
- [SIMD-0385 at 1974773](https://github.com/solana-foundation/solana-improvement-documents/blob/1974773ff2279699b534e41934248c40a1413bfa/proposals/0385-transaction-v1.md) supplies the message layout. The parser reads all instruction headers before their payloads. Every signature covers the message from its version byte through the last payload byte. The inspector checks selected structural limits and does not emulate a validator.

The SDK exposes both revision pins in `SIMD_0759_PREVIEW` and each successful result. Recheck both documents before testing newer draft formats.
