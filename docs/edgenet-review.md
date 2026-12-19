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

## Native v2 candidate

The opt-in `@qavvi/capsules/edgenet-native` client requires a **separately enrolled native guest**. The production endpoint above still runs the projection profile. Neither client falls back to the other. The native guest accepts only the unsigned 164-byte v2 System transfer. It parses and reconstructs every byte inside the guest and checks the wallet's Edgenet genesis, sender, recipient and maximum lamports. Changes to the header, permissions, compute settings, System instruction or account indices fail the review.

Use `reviewNativeEdgenetTransfer` for a fresh check and `verifyNativeEdgenetTransfer` for historical verification. In a secure browser context, provide an independent worker fingerprint and measurements, a trusted Edgenet RPC adapter and an atomic one-use store. The store may be asynchronous. Issue a fresh 32-byte lowercase hex nonce for each review and enforce the earlier of its own expiry and the receipt deadline. Keep the relay bearer on a server. Use a trusted **native** relay URL, separate from the projection endpoint.

```js
import { capsuleHttpTransport } from "@qavvi/capsules/http";
import { createTdxVerifier } from "@qavvi/capsules/tdx/verify";
import {
  reviewNativeEdgenetTransfer,
  verifyNativeEdgenetTransfer,
} from "@qavvi/capsules/edgenet-native";

export async function inspectNativePayment({
  message, policy, connection, store, relayUrl, workerPin, measurements, loadCollateral,
}) {
  const verifyHardware = createTdxVerifier({ measurements, loadCollateral });
  const input = { message, policy, workerPin, verifyHardware };
  const { review, evidence } = await reviewNativeEdgenetTransfer({
    ...input,
    connection,
    store,
    transport: capsuleHttpTransport({ url: relayUrl }),
  });
  return { review, evidence };
}
```

The caller chooses a wallet policy as in the earlier example. The connection supplies `getGenesisHash()` and `isBlockhashValid(blockhash, { commitment, minContextSlot })`. The SDK checks genesis and blockhash on each side of the review, and rejects stale slots or changed wallet inputs. For an archived record call `verifyNativeEdgenetTransfer({ message, policy, review, workerPin, verifyHardware })`. This rechecks the quote, worker signature and exact transfer binding. Neither method signs, simulates or broadcasts a transaction. Continue to require approval, fresh fee and blockhash checks, signature verification and finalized settlement separately.

The native review version is `qavvi.edgenet.v2.system-transfer.review.v2` and the evidence scope is `system-transfer-v2-native`. Both guests use the padded wallet relay format. The public manifest model alone cannot distinguish their review scopes. Check the pinned guest measurements, worker key and private review with the matching verifier.

The native challenge and commitment are separate SHA-256 hashes of UTF-8 JSON arrays in this exact order.

```js
[purpose, version, nonce, opening, genesisHash, sender, recipient, maxLamports, messageBase64]
```

The purpose strings are `tdx-challenge` and `commitment`. The guest compares the first digest to the challenge it quoted for that one-use manifest and signs the second digest together with the receipt signature. The wallet checks both. The native payload includes the version, nonce, opening, policy and original base64-encoded v2 message, padded to 6144 bytes before encryption. Keep the opening and full review private. A receipt digest alone cannot prove which transfer was reviewed.
