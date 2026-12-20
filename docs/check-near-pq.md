# Check NEAR's hybrid encryption rollout

From an Agent Kit checkout with Node.js 22 or newer, run the following command.

```sh
npm run --silent private:check-near-pq
```

The script sends two public GET requests per [Moss model](../review/shared/gpu-models.js) to `https://cloud-api.near.ai/v1/attestation/report`. Each uses a fresh nonce and ephemeral key mode. The first requests Ed25519 as a control. The second requests [X-Wing with ML-DSA-65](https://github.com/nearai/inference-proxy/blob/90369069c17ed643dabe7091c280746721551343/docs/e2ee.md#post-quantum-ephemeral-model-keys). NEAR sees your IP address, timing and model choices. No prompt, API key, inference request or payment is involved.

The JSON report compares the responses for each model.

- `profile-rejected` means the control fields matched and the endpoint explicitly rejected the requested signing algorithm.
- `candidate-unverified` means both responses had the expected model, nonce, profile, worker count and key fields. Hardware reports still need independent verification.
- `inconclusive` covers a failed control, timeouts, rate limits, service errors and unexpected responses.

Exit code 0 means every comparison was conclusive, including explicit rejections. Exit code 1 means at least one comparison was inconclusive. Extra arguments produce exit code 2.

This diagnostic checks response fields only. It cannot establish hardware authenticity, working inference or availability in Moss. It never updates trusted measurements or enables a route.
