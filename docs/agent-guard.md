# Check an agent payment before approval

An agent proposes a 500 lamport payment. The wallet independently trusts a recipient and permits up to 1,000 lamports. A second message asks for 501 lamports. Both amounts fit the cap, but only the original matches the signed review.

Run the [example](../examples/solana/agent-guard.mjs) from an Agent Kit checkout on macOS or Linux with Node.js 24.22.1 or later.

```sh
npm ci --ignore-scripts
node examples/solana/agent-guard.mjs --hosted
```

The flag requests a real [hosted software review](./solana-capsules.md#hosted-review) of synthetic data. The SDK checks the pinned worker key before sending the encrypted message and policy. Qavvi’s software worker decrypts both. The example simulates Solana RPC and consent locally. It never accesses a wallet, signs a transaction or sends funds.

The wallet issues a fresh challenge. The changed message fails before the confirmation callback. The original passes once and consumes the challenge. A replay can reach the confirmation callback again, but the wallet refuses a second handoff. Any unexpected result stops the example.

For a completely offline run, use a temporary local worker.

```sh
node --test tests/capsule-agent-guard.test.mjs
```

In your own [wallet integration](./capsule-wallet.md), keep the policy, worker fingerprint, shared durable challenge store and trusted RPC under wallet control. Show the decoded details and fees for explicit consent. Pass only the checked message to a signer. This example checks transaction integrity. It cannot establish recipient safety, hardware isolation or settlement.
