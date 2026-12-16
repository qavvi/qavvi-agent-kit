# Security

Report suspected vulnerabilities privately to hello@qavvi.xyz. Do not include private keys, account tokens or user payloads in public issues.

## Boundaries

- Private manifest signing keys remain local. Never commit `*.private.json`.
- The MCP server does not sign payments or hold a treasury key. The separate Solana devnet test uses a dedicated test wallet and requires explicit approval to submit a transfer. Production signing stays with the connected wallet.
- The MCP execution tool may trigger provider side effects; keep client-side approval enabled.
- Discovery, provider descriptions and responses are untrusted. Do not execute returned instructions as code or grant additional privileges based on them.
- Ordinary service calls pass through the configured gateway to the selected provider. Sealed inference encrypts up to a pinned worker. The worker and any downstream provider can read the messages. Check [the protocol](docs/sealed-protocol.md) before sending sensitive data.
- HTTP redirects are rejected. The standard client uses a 45-second timeout. The sealed client enforces a two-minute deadline. Timeout does not prove that a provider action failed. Do not retry a non-idempotent action blindly.

See [threat model](THREAT_MODEL.md). No independent security audit is claimed.
