# PQ402 SDK 0.9.1 and Qavvi Capsules

The SDK declares `@qavvi/capsules` as an optional peer with range
`^0.32.0 || ^0.33.0`. npm checks that range when both packages are direct
dependencies. Only 0.33.0 installed alongside the SDK in this sample.

| Capsules release | Source | Default npm resolution | Isolated runtime checks |
| --- | --- | --- | --- |
| 0.33.0 | npm | Installed | Passed |
| 0.35.0 | npm | ERESOLVE | Passed |
| 0.36.0 | GitHub release | ERESOLVE | Passed |

Node 22.22.0 and 24.22.1 produced the same results with npm 11.6.2.
The runtime checks install Capsules in a parent project and the SDK in a
separate child project. They confirm the hook resolves the parent release.
This diagnostic layout leaves the published peer range unchanged.

## What passed

- `@pq402xyz/sdk/qavvi` loaded with `requireQavvi()`. All nine Capsules
  functions used by its Edgenet and Bridge hooks were present.
- The SOL and USDC Bridge helpers rejected invalid challenges locally.
- Both libraries verified both ML-DSA-44 signatures on
  [the archived Edgenet transaction](./fixtures/edgenet_settlement.bin)
  and agreed on the message digest and signer addresses.
- With a fixed genesis response, the Edgenet guard refused the fixture's
  1,000 lamport transfer against a 999 lamport limit.

The probe blocks fetch and stops before hardware review. Live worker
availability, signing, submission and settlement remain untested here.

## Reproduce

Download `qavvi-capsules-0.36.0.tgz` from the
[GitHub release](https://github.com/qavvi/qavvi-agent-kit/releases/tag/v0.36.0).
From the repository root, run

```sh
node examples/pq402/compatibility.mjs /path/to/qavvi-capsules-0.36.0.tgz
```

The script checks the [release SHA-256](../../docs/solana-capsules.sha256)
before installing anything. It uses the public npm registry, a temporary
home and cache, empty npm configuration and disabled lifecycle scripts.
The script removes its installations and cache on completion and exits
with an error if the observed results differ from the table.
