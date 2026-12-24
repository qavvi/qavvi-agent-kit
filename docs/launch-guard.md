# Launch Guard

A buyer can require a creator's token lock to hold for the next hour. In this prototype, the Solana program checks that condition in the same transaction as the SOL payment and token delivery. If the condition fails, the trade rolls back. Solana can still charge a transaction fee.

**Local Solana VM only.** This is a bilateral trade between two signers. It is unaudited and has no deployment, exchange integration or production custody. Never fund the fixture addresses.

## Reproduce it

Use Node.js 24.22.1, Rust and cargo-build-sbf 4.6.0 from a checkout of this repository. The build may download public toolchains and crates. The rehearsals use no RPC, wallet or funds.

```sh
npm ci --ignore-scripts
node cli/launch-guard.mjs --demo
npm run test:launch-guard
```

The first command after installation measures actual signed packets. The second builds the [Solana program](../programs/launch-guard/src/lib.rs), runs host tests, loads the compiled program in Mollusk and checks the SDK output independently in Rust. The SDK modules are available in a local source build under `@qavvi/capsules/launch-guard`. The registry release 0.32.0 predates them.

## What a buyer can require

The [VM tests](../programs/vault-tests/tests/launch_guard.rs) use a synthetic lock of 50 tokens, with six decimals. The buyer offers 0.02 SOL for one token from a separate seller.

1. With 50 tokens locked and no pending withdrawal, both assets move.
2. A creator requests a withdrawal of five tokens. Replaying the buyer's previous order now fails because the approval nonce changed. A new order that forbids pending withdrawals fails too.
3. A buyer who permits a pending release must still get the minimum locked amount through their entire time window. Just before the release boundary, 50 count. At the boundary, only 45 count.
4. The VM also places transfers before a failing assertion and checks every balance reverts. The SDK permits only the intended three instructions, in order.

The check only covers tokens held by that vault. It cannot identify the source of deposits or prevent sales from other wallets. It offers no assurance about token price, liquidity or the creator's identity.

## Withdrawal controls

The vault address commits to the creator, mint, SHA-256 digest of the ML-DSA-44 public key, earliest release, notice period and withdrawal cap. The token account belongs to the program-derived guard address. Anyone can deposit into the correct token account. Only the release path can move tokens out under these program rules.

- The SDK expects a creator wallet. The program requires the creator's signer privilege and a valid ML-DSA-44 signature on the exact withdrawal request. Keep the two authorizations independent. The program cannot determine who controls either key.
- The signed digest binds the program, guard, policy, current nonce, amount and last valid slot. The maximum remaining validity is 150 slots. The program verifies the signature, consumes the nonce and allows only one pending withdrawal.
- Every withdrawal must respect at least 24 hours of notice, the original unlock time, the per-release cap and a minimum of 24 hours between executions. The buyer's horizon must be strictly shorter than the notice period. A new approval therefore cannot mature during that window.
- Anyone can execute a mature withdrawal. The destination must be the creator's associated token account. A failed token transfer reverts the state change. A missing or ineligible destination can delay release.
- There is no emergency exit, cancellation, key recovery or rent reclaim. A lost signing key can strand assets. A production design needs a reviewed recovery policy, cluster-specific signing domain, audited deployment and explicit upgrade-authority rules.

## Integrating the prototype

Inputs use base58 addresses, timestamps in Unix seconds, slots as safe integers and raw token quantities and nonces as unsigned decimal strings. The client verifies trusted terms supplied separately from the transaction. Require independent evidence of the intended creator, mint, policy and program before presenting any protection claim.

```js
import {
  inspectLaunchGuard, buildGuardedSale, verifyGuardedSale,
} from "@qavvi/capsules/launch-guard";

const condition = {
  minLocked: "50000000", horizonSeconds: 3600, requireNoPending: true,
  expectedNonce: "0", slot: snapshot.slot, validUntilSlot: snapshot.slot + 100,
};
const preflight = inspectLaunchGuard(policy, condition, snapshot);
const unsigned = buildGuardedSale(policy, condition, terms);
// Both wallets review the same message. Supply their signed bytes separately.
verifyGuardedSale(policy, condition, terms, signedWire);
```

A snapshot contains the guard, mint, vault, slot and clock from one trusted bank. Preflight can go stale. The program rechecks custody during execution. The exact sale uses instruction 7, a System Program SOL transfer and SPL TransferChecked. Both traders must sign, with distinct, canonical token accounts that still have the right owners. The SDK rejects extra instructions, modified amounts, swapped signatures and altered guard conditions. Instruction 6 is the standalone lock assertion. It checks no external route or trader accounts.

Initialization takes five instructions, including two public key writes and two growth steps. Execute each separately. The final account occupies 24,440 bytes. Only create and fund the vault ATA after final preparation and independent confirmation of key possession. Withdrawal approval uses four signature writes and a queue instruction. Use `launchGuardComputeBudget("prepare")` before the final growth step and `launchGuardComputeBudget("queue")` before queueing. The rehearsal uses 1,350,000 and 450,000 CU respectively. The SDK provides no broadcast or automatic retry.

## What was measured

| Signed packet | Bytes | Remaining |
| --- | ---: | ---: |
| Largest setup or approval packet, separate payer | 1,103 | 129 of 1,232 |
| Ed25519 buyer and seller | 565 | 667 of 1,232 |
| v2 ML-DSA-44 buyer and seller | 7,920 | 272 of 8,192 |

The v2 rehearsal creates two typed signer addresses, builds the corresponding token accounts and signs the same 452-byte message twice with independent ML-DSA-44 keys. Each signature uses its own raw address as context. [Rust independently verifies the signed wire](../programs/vault-tests/tests/typed_guard.rs). In a separate synthetic bank the VM ran the three decoded instructions. A shortfall of one raw unit stopped the purchase without changing balances. At the exact floor, 20,000,000 lamports and 1,000,000 raw token units changed hands. The v2 packet is an offline compatibility test. The local VM accepts supplied signer privileges and does not execute a native v2 validator transaction.

[Experimental Solana Kit](../tests/interop/solana-kit/protocol.test.mjs) reproduced both signed v2 packets byte for byte and derived the same typed signer addresses.

The compiled program exercised both classic SPL Token and a narrow Token-2022 profile. The latter used [archived $QAVVI mint bytes](../tests/fixtures/authorities/qavvi.json) at slot 484765545 with simulated token balances, owners and orders. Peak measured purchase costs across the standard timing cases were 10,238 CU for classic SPL and 16,345 CU for the archived mint. A synthetic 4,096-byte metadata case used 87,405 CU. These are local instruction measurements. They exclude native signature processing, network fees and production account contention.

Mints require positive supply, at most 18 decimals, and no mint or freeze authority. Token-2022 allows a plain mint or an immutable self-referencing metadata pointer with immutable metadata. Token accounts must have only the immutable-owner extension for Token-2022. The program rejects unsupported extensions, native accounts, frozen balances, delegates and close authorities. Support for this mint says nothing about other launches until their own account data passes the checks.
