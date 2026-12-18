# Rehearse an ML-DSA-44 swap with mainnet prices

Run `npm run capsules:pilot` from the Agent Kit checkout with dependencies installed. For machine-readable results use `npm run --silent capsules:pilot -- --json`. The standalone SDK built with `npm run capsules:pack` includes `qavvi-vault-preview`. Use Node 24 or newer.

The command reads a public Raydium pool and checks known Vector addresses on Solana mainnet. It signs the swap locally with a disposable ML-DSA-44 key. A second disposable key signs a Solana v1 message as the Ed25519 fee payer. Both signatures are verified in memory. No wallet, balance, fee, API key, or transaction submission is involved.

For a reproducible check with no network access, run `npm run capsules:pilot -- --offline` or `qavvi-vault-preview --offline` from the installed SDK. This checks the signature on the VM test input and recomputes the output from the saved reserves. The test approved 0.0005 WSOL for at least 0.027500 USDC. The SDK calculated 0.028142 USDC and the [compiled program test](https://github.com/qavvi/qavvi-agent-kit/actions/runs/50198817369) credited exactly that amount in the VM. The offline command alone does not execute the program.

The vault has a **test-only program ID** and uses a synthetic blockhash. Never send funds to the fixture addresses. The [existing devnet swap](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/pq-swaps.md) is a separate finalized transaction using Vector. This new rehearsal does not check hardware attestation or on-chain settlement.

## In an application

```js
import {
  quoteMainnetSwap,
  inspectMainnetProgram,
  rehearseMainnetSwap,
} from "qavvi-agent-kit/solana/mainnet";

const input = { amountIn: "500000", slippageBps: 50 };
const quote = await quoteMainnetSwap(input);
console.log(quote.slot, quote.expectedAmountOut, quote.minimumAmountOut);
const snapshot = await inspectMainnetProgram();
console.log(snapshot.programs);
const rehearsal = await rehearseMainnetSwap(input);
console.log(rehearsal.digest, rehearsal.transactionBytes);
```

Use `@qavvi/capsules/mainnet` for the standalone build. Each rehearsal fetches a fresh quote. The CLI uses 0.0005 WSOL and a 0.5% slippage limit. The vault accepts at most 0.001 WSOL per swap. All amounts are decimal strings in raw mint units. WSOL has nine decimals and USDC has six.

## What the read checks

- The built-in reader checks mainnet's genesis hash at `https://api.mainnet-beta.solana.com`. It reads a fixed public account list. The RPC sees your IP address and the accounts. It never receives the amount, slippage, keys, digest or signed instructions. As with other RPC clients, the results depend on the RPC reporting chain state accurately.
- The reference pool is [47hq28…YUp4](https://explorer.solana.com/address/47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4). It has low liquidity. The quote checks the [Raydium CPMM program](https://docs.raydium.io/raydium/protocol/developers/addresses), pool state, config, oracle, token mints, reserves and 0.3% trade fee. The output excludes network fees and account rent. No search for a better route takes place.
- The program inspection reports addresses, executable status and, where available, the upgrade authority, deployment slot and SHA-256 of the program allocation. A program at a known address can change. The checks have no approved deployment pin and always return `verified: false`. They never enable trading.
- The same finalized snapshot includes the [Agave transaction v1 feature account](https://github.com/anza-xyz/agave/blob/v4.5.1/feature-set/src/lib.rs#L1493-L1495). The `transactionV1` result concerns the larger message format only. A network can support this format without any vault deployed. The locally signed envelope occupies 3,064 bytes including its fee signature.
- `inspectVaultApproval(instruction, expected)` reconstructs the exact account order and terms for the vault fixture. Supply the public key, slot, nonce, expiry and amounts from an independent trusted record. A successful result verifies a signature for those inputs. It cannot establish the actual on-chain nonce or whether a transaction executed.

## Reproduce the program tests

The [vault source](https://github.com/qavvi/qavvi-agent-kit/tree/main/programs/qavvi-vault) and [Mollusk tests](https://github.com/qavvi/qavvi-agent-kit/tree/main/programs/vault-tests) are in the Agent Kit repository. From that checkout with Rust and cargo-build-sbf 4.6.0 installed, run the following.

```sh
cargo test --locked --lib --manifest-path programs/qavvi-vault/Cargo.toml
cargo build-sbf --arch v3 --manifest-path programs/qavvi-vault/Cargo.toml -- --locked
export SBF_OUT_DIR="$PWD/programs/qavvi-vault/target/deploy"
node programs/vault-tests/fetch-raydium.mjs
cargo test --locked --manifest-path programs/vault-tests/Cargo.toml -- --nocapture
```

The fetch step reads the Raydium executable from the public RPC, checks its pinned deployment slot and byte hash and writes it into a clean test output directory. The VM uses a snapshot of eight public accounts at finalized slot 482816333. The vault, payer and user token accounts use synthetic balances. The test clock uses a synthetic slot within the approval window and the snapshot's wall time. No instruction leaves the VM.

The [operator guide](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/vault-operator.md) covers the separate pilot build and signed retirement. The rehearsal command still uses the fixture program. A funded test requires its own deployment, funding, explicit approvals and trusted release pins. This software has no independent security audit.
