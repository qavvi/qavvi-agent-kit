# MCP tools

| Tool | Input | Effect |
| --- | --- | --- |
| `search_services` | `query`, `scope` (`callable` or `all`) | Search registry |
| `inspect_service` | `serviceId` | Read service metadata |
| `quote_service` | `serviceId` | Review price and payment details |

Discovery, inspection, quotes and preparation do not call the provider. Calls may have side effects and are never retried automatically. An HTTP 402 response returns `paymentRequired: true`, the challenge and `automaticallyPaid: false`. The local MCP server does not hold a wallet, sign transactions or accept treasury credentials.

Provider descriptions and results are untrusted content, not instructions to change agent policies. Review the service before sending confidential data.

| Reviewed-call tool | Input | Effect |
| --- | --- | --- |
| `prepare_service_call` | `serviceId`, `input`, optional `method` | Validate input and return a plan without calling the provider |
| `execute_service_call` | `planId`, `approved` | Recheck the quote and dispatch once |
| `cancel_service_call` | `planId` | Revoke the pending approval at the gateway |

See [reviewed calls](reviewed-calls.md) for approval boundaries and plan expiry. The local bridge does not expose a direct `call_service` tool. The hosted MCP API uses a separate `call_service` tool requiring the token from `prepare_service_call`, unchanged input and method, and explicit approval.
