# Solana v2 transactions in Go

This test reads 38 signed transactions from Qavvi's existing public fixtures. It uses the experimental `txv2` package from [solana-go draft PR #556](https://github.com/solana-foundation/solana-go/pull/556). The local [Go module](go.mod) pins [the draft at cf3e56b](https://github.com/sonicfromnewyoke/solana-go/tree/cf3e56bb9805bac3b742cbdcb1a5d97ba3d60bae/experimental/txv2) and keeps the dependency separate from the JavaScript package.

## Run

From the repository root with Go 1.26 or later (tested with Go 1.27.5 on macOS arm64), run the following commands. The first command inside the module downloads dependencies. The test itself runs offline without a wallet, RPC endpoint or funds.

```sh
cd tests/interop/solana-go
go mod download
go mod verify
GOPROXY=off go test -mod=readonly -count=1 -v .
```

## Coverage

| Fixture | Transactions | Signers in wire order |
| --- | ---: | --- |
| [Edgenet transfers](../solana-kit/fixtures/edgenet.json) | 33 | ML-DSA-44 fee payer |
| [Synthetic transfers](../solana-kit/fixtures/mixed.json) | 3 | ML-DSA-44 fee payer, Ed25519 sender |
| [Edgenet slot 2113421](../../../examples/solana/edgenet-two-signers.bin) | 1 | Two ML-DSA-44 signers |
| [PQPay payment](../../../examples/pqpay/fixtures/payment.json) | 1 | ML-DSA-44 fee payer, ML-DSA-44 buyer |

Go decodes each transaction, checks the message and signer order, verifies every signature and re-encodes the signed message and full transaction byte for byte. The test changes one signature at a time and requires verification to fail for each of the 43 edits.

The 38 distinct transactions have 37 distinct IDs. Signing the original synthetic message again preserves its ID. Refreshing the blockhash changes it. Expected IDs come from the archives or, for the synthetic transfers and two-signer binary, Qavvi's [JavaScript inspector](../../../src/capsules/readiness-inspect.js).

The PQPay archive lists the buyer first. The test matches both public keys and signatures to their actual transaction slots. The separate ML-DSA-65 receipt, settlement, finality and network activation are outside this check.
