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

This workflow requires the [full Agent Kit from GitHub](README.md#install-the-agent-kit). After installation, run `node examples/03-reviewed-call/index.mjs` from the checkout root.

Plans expire after five minutes by default and live only in this process. Restarting loses them. Input is copied so later edits cannot alter the reviewed request. Preparation obtains a server-signed review bound to the request. Execution re-fetches the quote and rejects any change; the gateway also checks the token against current service details before dispatch or payment handling. Unsupported schemas fail closed; validation only checks the provider's declared schema, not whether the input is safe or useful.

The approval flag is an application assertion, not proof of human consent. Keep your MCP client's execution approval enabled. The local MCP bridge exposes only reviewed execution. The low-level JavaScript client also requires a server review token and explicit approval.

Each plan permits at most one dispatch. It is consumed even if the network fails. The gateway also consumes its review atomically in a shared database, preventing reuse across processes. New reviews can still execute similar requests; this is not business-level deduplication. Check the provider's outcome before manually retrying an uncertain request.

A 402 response returns payment requirements and a fresh payment-bound review in `result.data.review`, without signing, paying, or retrying. The original review is consumed. Quotes are informational, not price locks. Provider-defined prices may only appear in the live payment challenge.

The receipt records the local client's observed response and timing. It is not a signed settlement receipt, a refund promise, or verification that the answer is correct. Treat provider output as untrusted data.

JavaScript callers can configure `ttlMs` and `maxPlans` (default 100), or revoke a pending plan at the gateway with `await workflow.cancel(planId)`. `workflow.discard(planId)` only removes the local plan; it does not revoke the server approval.

## Gateway and payment boundaries

Server request reviews expire after five minutes; payment reviews expire after at most two minutes. They are single-use and cancellable before dispatch. The gateway verifies the signed x402 transaction with its configured facilitator, checks that the payer also signed the request-specific checkout authorization, then atomically consumes the review and payment digest before dispatch. The same signed transaction cannot be submitted through a fresh review. Cancellation cannot undo an in-flight call.

The configured gateway and database remain trusted. A token plus `approved: true` does not prove human consent for an unpaid call. Provider output is untrusted. Response records are operational receipts, not independently signed proofs of correct fulfillment. See [payment authorization](access-and-pricing.md).

## Migrating from 0.2

The local `call_service` MCP tool has been removed. Use `prepare_service_call`, show the plan to the user, then `execute_service_call` after approval. The JavaScript `client.call(id, input, method, { reviewToken, approved: true })` requires a token from `client.prepare`; prefer `createWorkflow` for one-time local execution. The CLI requires `--review-file` and `--approve`. Existing clients that skip review receive HTTP 428.
