# Verify a validator key removal request

When a validator unregisters its post-quantum finalization key, the transaction names the account that should receive the registration account's entire SOL balance. Check that destination against a separately approved address before relaying a signed packet. A valid signature on a different refund destination still fails this check.

This offline verifier targets [SIMD-0772 instruction 22](https://github.com/solana-foundation/solana-improvement-documents/blob/22a89cbdb526db9f08ec05e5cc3f813ade5e5568/proposals/0772-post-quantum-consensus-safety.md#unregistering-an-ml-dsa-44-public-key) and the [Solana SDK vote interface at 939e824](https://github.com/anza-xyz/solana-sdk/blob/939e8246440cd3ea9544f4df40f06d1f6dfa9ea9/vote-interface/src/instruction.rs). The proposal is a draft. The [Agave implementation](https://github.com/anza-xyz/agave/pull/17677) is under review. See [registration and proof of possession](simd-0772.md) for instruction 21.

## Run this revision

Use a checkout of this revision with Node.js 24.22.1 and the locked dependencies installed. These commands do not require a wallet, RPC or network access. The new commands are separate from the published 0.34.0 release.

```sh
node cli/vote-registration.mjs --demo-unregister
node --test tests/vote-unregistration.test.mjs
```

The demo generates six signed synthetic packets. The [Solana Kit test](../tests/interop/solana-kit/protocol.test.mjs) independently derives the program address, checks signer and writable privileges, and re-encodes each packet byte for byte. The largest packet includes two ML-DSA-44 signatures and measures 7,722 bytes. This only measures the signed wire format.

## Check an existing packet

```sh
node cli/vote-registration.mjs verify-unregister signed.bin policy.json
```

Use raw signed transaction bytes. Supply the following seven JSON fields from an independent source. Never build the approval policy from the packet under review.

| Field | Expected value |
| --- | --- |
| `voteAccount` | Validator's vote account |
| `withdrawer` | Current authorized withdrawer from independently authenticated vote state |
| `payer` | Transaction fee payer |
| `recipient` | Approved recipient of the registration account balance |
| `blockhash` | Expected recent blockhash |
| `computeUnitLimit` | Integer from 1 to 1,400,000 |
| `loadedAccountsDataSizeLimit` | Integer from 1 to 67,108,864 |

Use base58 for the addresses and blockhash. The CLI exits with 0 on a match and 1 on failure. The JavaScript API throws on failure. In a Capsules package built from this revision, use the same export from `@qavvi/capsules/vote-registration`.

```js
import { verifyVoteUnregistrationTransaction } from "qavvi-agent-kit/solana/vote-registration";

const report = verifyVoteUnregistrationTransaction(signedBytes, approvedPolicy);
console.log(report.voteAccount, report.registration, report.recipient);
```

## Scope

Qavvi checks all transaction signatures, the derived registration PDA, the Vote Program, the four ordered accounts and the exact four bytes `16 00 00 00`. The recipient may be the withdrawer, payer or a distinct account. A signer receiving the refund must be writable. The vote account and program remain read-only. The registration PDA cannot receive its own refund.

This profile accepts standalone v1 and v2 packets with exactly the two resource limits above. It rejects extra instructions, accounts, privileges, priority fees and trailing bytes. A combined unregister and full vote withdrawal requires separate review. Instruction 22 carries no finalization key or proof of possession.

`signaturesVerified` means the signed request matches the expected roles. The verifier leaves `currentAuthorityVerified`, `executionVerified` and `refundVerified` false. Establish current authority, account ownership, key contents, blockhash freshness, network activation and actual balance changes independently. A removal would affect the next validator selection. Previously selected epoch keys and weights stay unchanged.
