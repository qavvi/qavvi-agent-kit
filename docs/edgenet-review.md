# Edgenet hardware review

Use a Capsule to check a single [Edgenet](https://solana.com/upgrades/post-quantum-transaction-signing) System transfer before asking the fee payer to sign. This profile accepts the exact unsigned 164-byte v2 message produced by `buildEdgenetTransfer`. It rejects other clusters, extra instructions, alternate compute settings, changed accounts and transfers above the wallet's limit.

## Run the live check

This Edgenet client uses Qavvi's production alias `https://qavvi.vercel.app/api/solana/v1/tdx`. It requires the pinned worker and Intel measurements on every review. A failed connection or verification stops the review.

From the Agent Kit root on Node 22.13 or later, run `node examples/solana/edgenet-hardware.mjs`. This contacts Solana Edgenet, Qavvi's TDX endpoint and Intel's collateral service. It discards a temporary signing key before contacting the network. It requests no funds, signs nothing and submits nothing.

The probe verifies a private review after JSON serialization, rejects a changed amount within the same spending limit and checks that a second attempt to consume the nonce fails. The temporary challenge store is deleted on exit.

## Integrate the check

The following module runs from the Agent Kit root. Supply an independently chosen wallet policy, a recent Edgenet blockhash, and a durable store from `openCapsuleStore` in an owner-only directory. Use decimal strings for lamport amounts. Keep the candidate message private and unchanged through approval and signing.

```js
import {
  buildEdgenetTransfer,
  edgenetGenesis,
} from "./src/capsules/edgenet.js";
import {
  reviewWithQavvi,
  verifyWithQavvi,
} from "./src/capsules/edgenet-review.js";

export async function reviewPayment({
  sender,
  recipient,
  maxLamports,
  blockhash,
  lamports,
  store,
}) {
  const policy = {
    sender,
    recipient,
    genesisHash: edgenetGenesis,
    maxLamports,
  };
  const message = buildEdgenetTransfer({
    sender,
    recipient,
    blockhash,
    lamports,
  });
  const { review, evidence } = await reviewWithQavvi({
    message,
    policy,
    store,
  });
  return { message, policy, review, evidence };
}

export async function inspectSavedPayment({ message, policy, review }) {
  return verifyWithQavvi({ message, policy, review });
}
```

`reviewWithQavvi` checks the genesis hash and [blockhash validity](https://solana.com/docs/rpc/http/isblockhashvalid) before and after review, verifies a fresh Intel TDX quote against [pinned measurements](tdx/qavvi-tdx-measurements-eacac8db5f10a43e95c1f9dd3a399b934e0aa57cfc6ccdbd9877c537599e7bc3.json) and consumes the local challenge once. Stop on error or expiry. Require user approval, recheck the exact bytes, fees and deadline immediately before signing and submit at most once. A changed blockhash requires another review.

## What the evidence covers

The SDK validates v2 framing locally. The deployed TDX worker checks a canonical v0 projection containing the same sender, recipient, amount and blockhash against the encrypted Edgenet policy. The attestation challenge and signed commitment bind these checks to the original v2 bytes. The SDK creates the challenge by concatenating four fields in order and hashing them with SHA-256.

1. UTF-8 `qavvi.edgenet.v2.system-transfer.review.v1`
2. The 32-byte wallet nonce
3. The 32-byte Edgenet genesis hash
4. The complete unsigned v2 message

The worker does not parse native v2 framing, verify the payer's signature, query the cluster or attest to settlement. Verify the signed transaction and settlement separately. Submitted transactions are public.

Keep `review` (including its opening), `policy` and `message` private. The first two support JSON storage. Restore message bytes as a `Uint8Array`. Historical verification checks the binding under current Intel collateral and the pinned worker identity. It cannot authorize a new payment or renew an expired review.

`evidence.receiptSha256` identifies the signed receipt using SHA-256 over UTF-8 JSON with sorted top-level receipt keys. Publishing this digest and the worker fingerprint alone gives readers a reference. They need the private evidence to verify the review.
