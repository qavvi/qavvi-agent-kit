# @quantum-ready/vector-kit

A [`@solana/kit`](https://github.com/anza-xyz/kit) client for **Vector**, Blueshift's account-abstraction
program that lets a post-quantum key (Falcon-512, ML-DSA-44, XMSS) control a Solana wallet, as
Airlock's fork deploys it on devnet.

> **Unaudited, devnet only.** Vector, its verifier programs, the npm signing libraries and this kit
> have not been audited. This deployment is on devnet only. Do not put real funds behind any of it.

| Program | Address | Post-quantum |
| --- | --- | --- |
| Vector | `DbtwJUKgyCDmYds6k1137Pq28hX9g12LtfCWLkDHAzib` | |
| Falcon-512 verifier | `BaBGKiGZxNxfSfeRTFHyYWh15m11bqEj4Dj6eRhhFqfU` | yes |
| ML-DSA-44 verifier | `6LoEpAAt7gL7o3QznFTBeCSAhMLWWhUShPsfvy1QjhFh` | yes |
| XMSS verifier | `8g1iFffdk1rijdWT6dCTbnAdzB3FSc3bzeLAiUKcTrEp` | yes |
| Ed25519 verifier | `HDNyTFV8Z7UKeyDiYbPGtcZu6GcpnXyhVvgDJ3tdvnEM` | no |

Vector checks no signature itself. A signing scheme is a **verifier program**: every Vector account
names its verifier in its header, and a transaction carries one `Verify` instruction of that program
per signer, right before Vector's `Advance`. The verifier's address is the scheme
(`schemeOfVerifier`, `VERIFIER_PROGRAM_IDS`, `isPqScheme`).

Not supported: **Winternitz** (no verifier that works with the deployed Vector exists on devnet:
upstream's is not deployed, and the one Airlock deployed for the previous build fails `Initialize`;
use XMSS for a hash-based key) and **MAYO-2** (deployed at
`FcSXVKRrNtx9VNKjUrk8JtFxLQGwqSnTFT74KTiEUAPq`, but there is no JavaScript signer for it). An account
of a verifier the kit does not know still decodes and parses, with `scheme: null`.

Earlier deployments (`74mXFW7BSAAwc6zQC2uYKuDcWnz17HHXMWqLnEeg9BJv`,
`5N1aR1s42HnbnafoTcXR5sFRFqYAzqyp6aTZj4FQERDZ`) are abandoned, and wallets made there do not carry over.

## Quick start: a Falcon-512 wallet

```ts
import { createSolanaRpc, createKeyPairSignerFromBytes, address } from '@solana/kit';
import {
  falcon512Keygen, createVectorWallet, sendVectorTransaction, getSystemTransferInstruction,
} from '@quantum-ready/vector-kit';

const rpc = createSolanaRpc('https://api.devnet.solana.com');
// An Ed25519 key still pays the fee: there is no post-quantum fee payer on Solana yet.
const payer = await createKeyPairSignerFromBytes(new Uint8Array(await Bun.file('builder-keypair.json').json()));

// 1. A Falcon-512 key. Keep keypair.secretKey safe: it IS the wallet.
const key = { scheme: 'falcon512' as const, keypair: falcon512Keygen() };

// 2. Create the Vector account and fund its system PDA (the wallet address) with 0.05 SOL.
const { ref } = await createVectorWallet({ rpc, payer, key, fundLamports: 50_000_000n });
console.log('Vector account', ref.vector, 'wallet (system PDA)', ref.system);

// 3. Spend from the wallet. One v1 transaction: the Falcon verifier's Verify (the signature),
//    Vector's Advance (checks it was made over this whole transaction), and a Passthrough that
//    runs the transfer with the system PDA as signer.
const { signature, sizeBytes } = await sendVectorTransaction({
  rpc,
  payer,
  signers: [{ key, ref }],
  instructions: [getSystemTransferInstruction(ref.system, address('<recipient>'), 1_000_000n)],
});
console.log(signature, `${sizeBytes} bytes`);
```

Other schemes: `{ scheme: 'mldsa44', keypair: mldsa44Keygen() }` (creating the account takes three
`Initialize` calls, which `createVectorWallet` puts in one transaction, about 1.13M compute units);
`{ scheme: 'xmss', identity, signer, nextKey? }` (256 signatures per key; `identity` is the account's
**first** 41-byte key, `signer` the key it holds now, `nextKey` another 41-byte key to rotate to).
For an XMSS key that must survive a restart use the persistent `SigningKey` from
`@blueshift-gg/solana-xmss/signer` (Bun; it records a leaf as used before it signs). The in-memory
`xmssKeygen()` is for tests and throwaway wallets. An XMSS signature spends its leaf even if the
transaction never lands.

Several signers: pass several entries in `signers` (any schemes). Each gets its own `Verify`, one
`Advance` lists them all, and one `Passthrough` signs as all of them. Every signer signs the same
32-byte message, which becomes every signer's next nonce. The passthrough signs as the system PDA,
or as the Vector account itself where the wrapped instructions name it as a signer
(`getWithdrawInstruction`, `getCloseInstruction`, a migration); `asSystem` overrides the choice.

Changing a wallet's key or scheme: `migrateVectorWallet({ rpc, payer, signer: { key, ref }, newKey })`.
The address and the system PDA stay, the header's verifier and the stored key change, and the
returned `ref` is what the new key signs with from then on (the address can no longer be derived
from the key). Judges see it with `findMigrations`.

## For judges

```ts
const tx = landedTransactionFromRpc(await rpc.getTransaction(sig, { encoding: 'base64', maxSupportedTransactionVersion: 1 }).send());
const parsed = parseVectorTransaction(tx, [VECTOR_PROGRAM_ID]);
for (const s of parsed.advances[0].signers) console.log(s.vector, s.scheme, s.postQuantum);

const account = await fetchVector(rpc, vector, { programIds: [VECTOR_PROGRAM_ID] });
// account.scheme ('falcon512' | 'mldsa44' | 'xmss' | 'ed25519' | null), account.postQuantum, account.verifier
```

The scheme of an account is the verifier in its header (bytes 64..96), not a byte and not something
the address tells you: a migrated account keeps its address.

## What is in here

- `scheme.ts`: program ids, the scheme table and both-ways scheme and verifier lookups, errors, the
  account header, `findVectorPda`, `findSystemPda`, `deriveVector`, `vectorRefAt`,
  `decodeVectorAccount`, `fetchVector`.
- `identity.ts`: from a public key to the key an account is created with: the Falcon-512 prepared
  key (`falcon512Identity`) and the XMSS key with its leaf (`xmssIdentity`, `xmssNextKey`).
- `instructions.ts`: Initialize (ML-DSA-44: three calls), Migrate, Verify, Advance, Passthrough,
  Withdraw, Close, InitializeNonce, CloseNonce, System transfer, and the instructions-sysvar
  serialization.
- `message.ts`: the message every signer signs, bit-exact with the program (tested against the Rust
  reference vectors and end to end on a validator).
- `keys.ts`: key generation, signing (padding, prefixes, contexts) and offline verification. Also
  Winternitz one-time keys, for programs of your own that verify them (not a Vector scheme here).
- `transaction.ts`: v1 transactions on Kit 8.6 (`createTransactionMessage({ version: 1 })`),
  send-and-confirm over HTTP, exact wire size. The sender refuses a transaction over 4,096 bytes
  before signing (`TransactionTooLargeError`), retries HTTP 429, 5xx and network errors with back-off
  (re-sending the same signed bytes, never re-signing), polls at most once a second, and reports the
  signature as soon as the RPC took it (`onSignature`, or `setSendHooks` for every send in the
  process). If the confirmation cannot be seen, `TransactionUnconfirmedError` carries the signature:
  the transaction may have landed, so look it up before sending again. `PreflightError` is only a
  preflight (simulation) refusal; `TransactionFailedError` is a landed, failed transaction.
- `vector.ts`: `createVectorWallet`, `buildVectorInstructions`, `sendVectorTransaction`,
  `estimateVectorTransactionSize`, `migrateVectorWallet`. `buildVectorInstructions` checks the size
  with placeholder signatures before any key signs, so an XMSS leaf is never spent on a transaction
  that cannot land.
- `landed.ts`, `parse.ts`: pure parsing of landed transactions for judges
  (`landedTransactionFromRpc`, `parseVectorTransaction`, `findMigrations`, `passthroughAuthorities`,
  `recomputeAdvanceMessage`, `findSystemTransfers`, `invokedPrograms`).
- `bytes.ts`: byte helpers. `index.ts`: exports everything above.

## Licence and attribution

MIT. A port of the Vector TypeScript SDK, `sdk/ts` of https://github.com/tiago18c/vector (branch
`airlock/multi-repo`, the source of the devnet deployment above), Copyright (c) 2026 Blueshift Labs
Limited, MIT License; see `LICENSE`.
