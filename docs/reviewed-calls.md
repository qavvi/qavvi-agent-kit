# Review a service call before running it

Prepare a request, review its input and quote, then explicitly execute it. Preparation reads metadata and validates JSON input; it does not dispatch the provider request.

```js
import { createWorkflow } from 'qavvi-agent-kit';
const workflow = createWorkflow();
const plan = await workflow.prepare('scope', { input: 'coinbase/x402' });
// Display plan.input and plan.quote in your application and obtain approval.
const output = await workflow.execute(plan.planId, { approved: true });
console.log(output.result);
```

The package is currently installed from this repository, not the npm registry. Run the included example with `node examples/03-reviewed-call/index.mjs` after `npm ci`.

Plans expire after five minutes by default and live only in this process. Restarting loses them. Input is copied so later edits cannot alter the reviewed request. Preparation obtains a server-signed review bound to the request. Execution re-fetches the quote and rejects any change; the gateway also checks the token against current service details before dispatch or payment handling. Unsupported schemas fail closed; validation only checks the provider's declared schema, not whether the input is safe or useful.

The approval flag is an application assertion, not proof of human consent. Keep your MCP client's execution approval enabled. The local MCP bridge exposes only reviewed execution. The low-level JavaScript client also requires a server review token and explicit approval.

Each plan permits at most one dispatch. It is consumed even if the network fails. This prevents concurrent reuse in the session, not duplicate requests across processes or new plans. Check the provider's outcome before manually retrying an uncertain request.

A 402 response returns payment requirements without signing, paying, or retrying. Quotes are informational, not price locks. Provider-defined prices may only appear in the live payment challenge.

The receipt records the local client's observed response and timing. It is not a signed settlement receipt, a refund promise, or verification that the answer is correct. Treat provider output as untrusted data.

JavaScript callers can configure `ttlMs` and `maxPlans` (default 100), or discard a pending plan with `workflow.discard(planId)`.

## Gateway and payment boundaries

Server review tokens expire after five minutes and are reusable until expiry. Only the kit’s local plan is single-use; the server does not provide global replay prevention. Tokens are integrity checks on the request, not user authentication. The configured gateway is trusted to prepare and enforce them. Provider output and optional publisher signatures still need independent evaluation. Native provider pricing remains unknown until its x402 challenge arrives.

## Migrating from 0.2

The local `call_service` MCP tool has been removed. Use `prepare_service_call`, show the plan to the user, then `execute_service_call` after approval. The JavaScript `client.call(id, input, method, { reviewToken, approved: true })` requires a token from `client.prepare`; prefer `createWorkflow` for one-time local execution. The CLI requires `--review-file` and `--approve`. Existing clients that skip review receive HTTP 428.
