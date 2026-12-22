# Qavvi Q-Day Audit

This run targets the Solana Quantum Readiness Challenge 10 devnet stack. It uses a single fresh SPL mint. Its only issued unit sits in the associated token account of the Challenge 2 Falcon wallet. The same wallet controls upgrades to the Challenge 3 one-time vault program. The separate Challenge 7 Smart Account uses two Vector wallets, one Falcon-512 and one ML-DSA-44.

## Verify the public evidence

Run these from the challenge workspace root, with the existing Bun dependencies installed. No wallet, private key, signing or submission is required.

```sh
bun test src/qday/checks.test.ts
bun src/qday/export.ts --offline
bun src/qday/export.ts --live
```

The offline verifier uses the three full receipts in `evidence/10-{create,mint,handover}.json`, their matching base64 RPC transaction records in `evidence/rpc/`, `evidence/falcon-public.bin`, the public pre-issuance nonce and key in `evidence/10-mint-prior.json`, and one bank of account data in `evidence/10-snapshot.json`. The live verifier queries the public Solana devnet endpoint at finalized commitment. It needs the receipts, key and prior nonce. Use `--save` to capture the first complete public RPC bundle after finalization. It refuses to replace files already present and verifies the archive offline before returning.

Both checks verify every outer signature, the initialized mint, the Falcon authorization over the recomputed Vector message, and the exact MintToChecked instruction in the signed payload and reported inner call. They check the one-unit balance increase, supply, owner, disabled freeze authority, and absence of token delegates. They also verify the program address, loader, ProgramData, pinned binary digest and upgrade authority. The Smart Account checks cover settings and vault derivation, threshold, signer permissions, absence of a settings authority, both current Vector verifiers and their public keys.

The transaction signatures authenticate the signed messages. Execution results, balances, account data and finalization are RPC observations. The archived snapshot captures one point in time. A fresh check may differ after a key rotation, a deployment or devnet history pruning. Qavvi's builder signs the outer transactions with Ed25519 and pays devnet fees. Falcon controls the mint and receives upgrade authority. This exercise makes no claim about mainnet, native post-quantum network signatures or independent consensus verification.

## Operator runbook

Only the Qavvi devnet operator can perform these steps. All state-changing operations require the existing pinned builder. Issuance also needs the matching Challenge 2 Falcon key. Keep both private. The examples below default to local signing and RPC simulation. Add `--send` to each create or mint command only after reviewing its simulation. A confirmed creation must precede minting.

```sh
bun src/qday/main.ts create
bun src/qday/main.ts mint
```

Creation allocates and initializes a new mint and its associated token account atomically. Its temporary account key is used once in memory. The simulated address differs from the sent one. The mint authority is assigned directly to the Falcon wallet and freeze is disabled at creation. Issuance uses the mint in the verified creation receipt and refuses a nonzero starting supply.

After deploying the pinned test program and checking Challenge 3, simulate the authority change separately.

```sh
program=4BXR6Y9BbvzQ6eKwBvsdMpKfCrL1JHntmkJGbg7eQVfi
binary=vault-program/target/one_time_vault.so
bun src/qday/main.ts handover "$program" "$binary"
```

The expected SHA-256 is `14e631050a7d20fee482ddac89ca8d7f10ef2b171b2c831ff3e138a82bd35f55`. The operator must add both `--send` and `--confirm-upgrade` to transfer authority. The loader's SetAuthority instruction does not require the new PDA to sign. After transfer the builder can no longer upgrade the program alone. Keep the Falcon key secure. After the change finalizes, run the public export and check the independent readback.

```sh
bun src/qday/main.ts audit "$program" "$binary"
bun src/qday/export.ts --save
bun src/qday/export.ts --offline
```

The signing flow reserves each step in an exclusive `.signed.json` receipt before broadcast. If a response is delayed, check that exact signature. Running the same command again reads the existing transaction and can recover its missing confirmed receipt with the original send flags. It never automatically resends. Preserve the receipts and resolve any failed or expired signature before any further action.
