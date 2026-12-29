# Wallet Compatibility Lab

Does a signed Solana v2 transaction survive the handoff between wallet and app? Run the same file through Capsules, Solana Kit and web3.js. This lab reads a local file without broadcasting it. The report leaves out the signed bytes, addresses and transaction ID.

## Check your own transaction

Use Node.js 24.22.1 or later. From the repository root, install the root and lab dependencies separately. The previews can produce prerelease peer warnings. Both dependency sets have lockfiles.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm ci --ignore-scripts --no-audit --no-fund --prefix tests/interop/wallet-lab
node tests/interop/wallet-lab/check.mjs examples/solana/edgenet-two-signers.bin
```

Replace the last path with a fully signed raw v2 transaction up to 8,192 bytes. Keep keys, recovery phrases and private customer data out of this folder. Redirect stdout to a JSON file to share the result. Exit 0 means the SDKs matched, 1 means verification or compatibility failed and 2 means the arguments or file need attention.

Capsules verifies the signatures and identifies the fee payer and ordered signers. Kit decodes and re-encodes the message and transaction. web3.js checks the ID, verifies signatures and serializes the original transaction. These Solana previews share a Kit dependency. The [Go replay](../solana-go/README.md) uses a separate implementation. The lab does not check expiry, fee availability, instruction authorization, network acceptance or finality.

## Run all cases

```sh
cd tests/interop/wallet-lab
npm test
node matrix.mjs > observed.json
diff -u matrix-result.json observed.json
```

[The 38 signed files](matrix-result.json) include 33 Edgenet records from [our earlier corpus](../solana-kit/README.md), the two-signer transaction above, [PQPay's recorded payment](../../../examples/pqpay/README.md) and three synthetic transfers. Together they contain 43 transaction signatures. Re-signing the same message produces different bytes while keeping the experimental message ID. Refreshing the blockhash changes the ID. That is why 38 files have 37 IDs. The Solana [upgrade guide](https://solana.com/upgrades/post-quantum-transaction-signing) describes the draft convention.

The sponsor tests make fresh synthetic transfers using web3.js with temporary signers and a placeholder blockhash. They exercise both signing orders and every combination of Ed25519 and ML-DSA-44 for the sender and sponsor. The original signature must survive, including when a placeholder expands. Each case rejects a wrong amount, a wrong fee payer, reversed payment details, and substituting the sponsor for either the sender or the recipient. All 40 rejection checks use the checkout's policy code. An ML-DSA-44 sponsor alone cannot satisfy a policy that also requires an ML-DSA-44 sender.

## Test the stable reader against SolPQ

The [stable result](solpq-result.json) comes only from `inspectReadiness` in [@qavvi/capsules 0.37.0](https://www.npmjs.com/package/@qavvi/capsules/v/0.37.0). The preview dependencies do no work in this script. All seven transaction IDs and signature sets match, including four v2 records. Both 8 KiB size fixtures verify. The three 12 KiB fixtures exceed this reader's 8 KiB limit. The v2 controls include six accepted examples and 18 rejected inputs. This checks the reader and verifier. SolPQ determines its own index coverage and scores.

From the lab directory, obtain the three [public SolPQ data files](https://github.com/0xNyk/solana-pq-readiness/tree/ec23a4369bff09bde0d5c08e694eb86d8dc1ef7f/compat). The script checks their SHA-256 digests before parsing them. To repeat the offline part with your own pinned checkout, pass its compat directory to the script instead.

```sh
fixtures=$(mktemp -d)
rev=ec23a4369bff09bde0d5c08e694eb86d8dc1ef7f
for name in wires sizes invalid; do
  curl -fsS "https://raw.githubusercontent.com/0xNyk/solana-pq-readiness/$rev/compat/$name.json" -o "$fixtures/$name.json"
done
node solpq.mjs "$fixtures" > "$fixtures/observed.json"
diff -u solpq-result.json "$fixtures/observed.json"
```

## Integrate the lab into a wallet

The [wallet lab SDK](../../../src/capsules/wallet-lab.js) accepts your installed libraries. The [lab manifest](package.json) pins the preview versions used here. For a 0.38.0 build with those previews installed, pass an independently reviewed transaction ID and an optional [transfer policy](../../../docs/readiness.md#match-a-single-sol-transfer-to-an-order).

```js
import * as kit from "@solana/kit";
import * as web3 from "@solana/web3.js";
import { verifyWalletCompatibility } from "@qavvi/capsules/wallet-lab";

export function checkHandoff(signedBytes, expectedTransactionId) {
  return verifyWalletCompatibility(signedBytes, { kit, web3 }, {
    expectedTransactionId,
    requireMlDsa44Payer: true,
  });
}
```

Omit the policy to compare the current signed file alone. Supplying a policy, even an empty object, also requires the projected transaction with every signer on ML-DSA-44 to fit within 8,192 bytes. The CLI checks the current file.

Use trusted modules only. The provided libraries receive copies of the transaction. No signing keys or RPC connections are needed.
