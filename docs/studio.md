# Verify a signed Studio agent offline

A Studio agent file describes an AI assistant. It includes the model, instructions, conversation starters and answer checks. **The file is plaintext.** Read the settings before sharing or using it. Keep private material out of instructions and examples.

For an image question, open [Models](https://qavvi.xyz/models) and choose **Ask about an image** on GLM 5.3 Flash, Qwen 3.8 27B or Qwen3 VL. Studio shows you the exact resized image before approval. Check for sensitive details in the pixels. The agent settings file never includes the image. The local relay accepts text only.

## Get the fingerprint separately

Each signed export creates a fresh signing key. Save the 64-character fingerprint somewhere you trust. For an agent someone sent you, confirm the fingerprint through a separate authenticated channel. A person who can replace both the file and the fingerprint can sign a replacement.

## Check the original file

Use Node.js 22 or later in a trusted checkout. Install dependencies with `npm ci --ignore-scripts` before going offline. Replace `HEX` with the trusted fingerprint and use the path to the original export.

```sh
node cli/verify-studio-agent.mjs --fingerprint HEX agent.json
```

The command runs locally. It never starts the agent or contacts a service. On success, it prints the fingerprint, agent name, model, output limits, starter count and whether required and forbidden phrase checks are configured. A word limit of zero disables that check. The command exits with status 0 on success, 1 for a file or verification failure and 2 for invalid arguments.

Review the instructions yourself before using the agent. Verification shows that the settings match a signature from the expected key. It cannot identify the writer, judge the instructions, prove an agent ran or verify the hardware for a response. For evidence about a run, see [GPU receipts](gpu-receipts.md).

## Use the signed file in your own app

After checking the file, [serve the agent through the local relay](private-relay.md#serve-a-signed-studio-agent) and select its ID in your OpenAI-compatible desktop client. The relay verifies the same file again on startup. Model calls use a remote verified worker. To test your checks without using inference, keep reading.

## Test a saved answer offline

To check a model response or a draft against the signed rules, save it locally as plain UTF-8 text. The file must contain nonblank text and fit within 65,536 UTF-16 code units and 196,608 bytes. Run the following command from the kit checkout.

```sh
node cli/verify-studio-agent.mjs --fingerprint HEX --test-answer answer.txt agent.json
```

The verifier checks the signed agent against your fingerprint before opening the answer file. It never calls a model. It prints only numeric results. An answer that omits a required phrase might produce this report.

```json
{"words":42,"checks":3,"passed":2,"failed":1,"wordLimit":1,"requiredPhrase":0,"excludedPhrase":1}
```

For each configured rule, 1 means pass and 0 means fail. Disabled rules are omitted. A score with zero checks means the agent has no answer rules. Status 0 means no configured check failed. Status 3 means at least one failed. Invalid files or fingerprints give status 1. Invalid arguments give status 2.

The checks use the same rules as Studio. Text uses Unicode NFKC normalization, lowercase and collapsed whitespace. Phrases match literal substrings. Words count groups of letters and numbers, keeping internal apostrophes and hyphens together. These checks only cover word count and phrases. They cannot verify who generated the answer or whether it is accurate.

## What the verifier checks

- The compact UTF-8 JSON file must contain exactly `format`, `agent`, `publicKey` and `signature`, in order. Reformatting or adding a newline changes the file and fails the check.
- The SHA-256 digest of the raw public key must equal the fingerprint you supply.
- The ML-DSA-65 signature covers the UTF-8 bytes of `JSON.stringify(["qavvi.agent.v1", agent])`. The public key and signature use lowercase hexadecimal.
- Agent settings must match the Studio v1 schema and the kit's supported models. The local filter checks for common sensitive details. It can miss private content.

Run `node --test tests/studio-agent.test.mjs` for the offline acceptance and tamper tests.
