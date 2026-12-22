# Check private inference yourself

**The $0 check runs offline.** You can inspect what survives masking, change a byte of an encrypted request, replay it and verify a signed receipt. It uses synthetic text, a temporary local worker and a fixed example answer. It needs no wallet, API key, Qavvi login or model subscription.

## Reproduce the check

Use Node.js 22 or newer. Review the checkout and lockfile, then run these commands from the repository root. Only dependency installation needs network access. Disconnect before running the checks if you prefer.

```sh
git rev-parse HEAD
node --version
npm ci --ignore-scripts
npm run verify:privacy
```

A successful run exits with code 0 and zero failures. New keys, IDs, signatures and encrypted bytes are expected on every run. For the complete kit run `npm run check` and `npm test`. Some integration tests start loopback servers.

[Read the exchange test](../tests/private-evidence.test.mjs). It checks each model ID with a local worker, exercises the browser client's rejection of a substitute signing key and tests the offline CLI. A successful test says nothing about live model availability or actual provider behavior.

## What would leave the device?

Run this small example in the checkout. It prints only the synthetic outbound preview.

```sh
node --input-type=module <<'JS'
import { privatize } from "./shared/private-mask.js";
const review = privatize([{
  role: "user",
  content: "Please send the $120 receipt to billing@example.invalid. Account: 12345678."
}]);
console.log(review.messages[0].content);
JS
```

Expected text

```text
Please send the [AMOUNT_1] receipt to [EMAIL_1]. Account: [ACCOUNT_1].
```

The [minimizer](../shared/private-mask.js) combines the [prompt guard](../shared/prompt-guard.js), [English entity rules](../shared/entities.js) and optional phrases. Pass literal extra phrases as the second argument. Only the reviewed `messages` belong in the encrypted payload with the token limit. The full review object includes local values. Never send or log that object.

- Aliases repeat within one exchange. Context and repeated labels can still reveal identities. The tests include a code phrase that survives until explicitly masked.
- `review.restore(text)` expands recognized aliases locally. Detected credentials, private keys, account, card and identifier numbers remain hidden. The original input still exists on the device.
- A hostile reply can guess a label, change a fact or put a restored value somewhere unsafe. Review the answer as untrusted text. Keep it out of automatic actions, analytics and external links.
- Inspect every message, including history. Detection can miss unusual formats and other languages. Omit details the service should never receive. The low-level SDK and CLI send the text supplied by the caller and do not perform this review automatically.

## Who can read a cloud request?

| Boundary | Protection | Remaining trust |
| --- | --- | --- |
| Browser to Qavvi sealed worker | The [browser client](../src/sealed/client.js) checks a pinned worker identity and the selected mode and model. The [protocol](sealed-protocol.md) uses ML-KEM-768 with X25519, AES-256-GCM and ML-DSA-65 signatures. | The device and delivered code see the original input. The worker decrypts the submitted messages. A stolen worker seed can expose recorded traffic. Routing metadata, sizes and timing remain visible. |
| Worker to hosted model | For `qavvi-zdr`, the worker requests [Vercel zero data retention and no prompt training](https://vercel.com/changelog/zero-data-retention-no-prompt-training-on-ai-gateway) with one allowed provider. | Vercel and the model provider process the submitted text. Policy enforcement and deletion depend on the operators. A rejected or timed-out reply can follow a dispatched request. Ordinary `qavvi-gateway` receipts make no ZDR assertion. |
| Worker back to client | The signed receipt binds the manifest, route, request ID and encrypted exchange hashes. The client checks the reply against its session before releasing it. | The signer is the Qavvi worker. The receipt cannot establish the provider's identity, model execution, hardware, retention, answer quality or caller identity. |

The [model list](../shared/private-models.js) names the supported `qavvi-zdr` choices. The route is subject to server configuration, provider eligibility and available quota. A signed mode is a worker assertion. These public files do not include the hosted worker's routing code or independently verify its configuration.

## Verify a downloaded sealed receipt

Start with an independently trusted kit version and confirm the worker fingerprint through a separate trusted channel. Never choose the trusted fingerprint from the receipt itself. Use the mode and exact model you expected **before** sending.

```sh
node bin/qavvi-sealed.mjs verify ./sample.receipt.json \
  --mode qavvi-zdr --model anthropic/claude-sonnet-4.6
```

Other accepted private model IDs are `openai/gpt-5.4-mini` and `google/gemini-3.5-flash`. The verifier reads a local file, checks signatures with the [built-in worker pin](../src/sealed-client.mjs) or an explicitly trusted `--pin`, and rejects mismatched expectations. Try changing one character of the expected model. The command must fail even for an otherwise valid receipt.

Keep the receipt private. It omits the prompt, answer and encrypted bodies but exposes the model, mode, times, ID, public keys and hashes. Offline checks authenticate the worker's statement about ciphertext hashes. Comparing those hashes to a transcript requires the actual encrypted envelopes. An archived receipt can verify after expiry. Offline verification cannot detect subsequent key revocation.

## Separate confidential GPU route

The [NEAR AI browser client](../review/src/confidential/managed.ts) and [deployment allowlist](../review/src/confidential/pins.js) are also available for inspection. The [GPU receipt verifier](gpu-receipts.md) runs the same pin checks as the browser. Review them alongside [@nearai/inference-sdk 0.5.0](https://www.npmjs.com/package/@nearai/inference-sdk/v/0.5.0), its [verification guide](https://github.com/nearai/inference-sdk/blob/main/js/docs/verification-guide.md) and the [encrypted wire format](https://github.com/nearai/inference-proxy/blob/main/docs/e2ee.md).

This route defaults to `z-ai/glm-5.3-flash`. Choose a [verified model ID](gpu-receipts.md#which-workers-must-be-present) to select a different deployment. The client checks deployment measurements and GPU evidence before sending, then requires a verified `provider_tee` response signature before displaying the answer. The model worker sees plaintext. The relay can observe metadata. The pins preserve continuity from the first verified measurements. They cannot establish that the original software was benign, that the weights are authentic or that data was erased. This is a separate protocol using classical cryptography. Neither its hardware checks nor its model signature apply to Claude, GPT or Gemini. The offline tests cover hashes, signature checks and tampering with synthetic evidence. Full hardware verification uses public evidence services.

## Independent review

1. Record the exact kit commit, lockfile and runtime versions. Inspect the [SHA-256 digests](private-inference.sha256) with `shasum -a 256 -c docs/private-inference.sha256` or `sha256sum -c docs/private-inference.sha256`. The test suite checks the same digests on every platform.
2. To compare with an independently obtained application checkout, use the same file paths, stripping the `review/` prefix from mirrored sources. Compare raw bytes from the corresponding revision. A checksum file in the same repository detects drift. It cannot authenticate the source or establish what is deployed.
3. Read [the masking tests](../tests/private-mask.test.mjs), [guard cases](../tests/prompt-guard.test.mjs) and [protocol tests](../tests/sealed.test.mjs). Add synthetic cases for international formats, overlapping matches, misleading placeholders, altered ciphertext, swapped replies, duplicate claims and expired manifests.
4. For a deployment review, independently obtain the application source, build inputs, server policy, logging configuration and provider agreement. Inspect the exact browser build, key distribution, replay store and route enforcement separately. The local tests cannot settle those questions.
5. Document the scope, revisions, failures, fixes and retests. Report sensitive findings through the [security policy](../SECURITY.md). Never include a real prompt, credential or receipt in a public issue.

This package is for reproducible testing. No independent audit or certification is claimed. See [review status](security-review.md) and the [threat model](../THREAT_MODEL.md).
