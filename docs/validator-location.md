# Check Solana validator location data

[Open the checker](https://qavvi.xyz/validator-location) or use the dependency-free CLI from this repository. Both run the same [JavaScript implementation](../shared/validator-location.js) of [draft SIMD-0674 at 2a456ae](https://github.com/solana-foundation/solana-improvement-documents/blob/2a456ae23ad34c6e5855b9548a8646a3af6ea822/proposals/0674-validator-location-registration.md).

This is a local check of self-reported coordinates and instruction data. It does not locate a server, inspect a vote account, verify signatures, predict latency or check whether a Solana feature is active. No wallet, RPC, key or transaction is involved.

## Try the draft vectors

Run from the root of a checkout of [qavvi/qavvi-agent-kit](https://github.com/qavvi/qavvi-agent-kit) with Node.js 22 or newer. No package installation is required.

```sh
node cli/validator-location.mjs --lat-lon 50.110 8.680 --to --lat-lon 40.710 -74.010
node cli/validator-location.mjs --ecef 4051542 618526 4870645
node cli/validator-location.mjs --decode 1400000056d23d001e700900f5514a00
node --test tests/validator-location*.test.mjs
```

All three inputs for Frankfurt yield the same integer coordinates. The first command also checks New York and returns `distanceSquaredMeters` of `35726222993250`. Append `--to` and any of the three input formats to compare two points.

For sensitive input, keep coordinates out of command history. On a trusted machine, pipe one JSON object to `node cli/validator-location.mjs --stdin` (16 KiB maximum). The report includes the coordinates. Keep reports and clipboard contents private.

```json
{"lat":50.11,"lon":8.68,"to":{"x":1333729,"y":-4654333,"z":4138065}}
```

Each location accepts exactly one set of keys, either `lat` and `lon` (decimal degrees), `x`, `y` and `z` (integer meters), or `hex` (instruction data). The second location is optional. Exit code 0 means all supplied locations pass, 1 indicates an invalid location, and 2 means the input could not be parsed or used.

## What the checks cover

- Convert WGS84 degrees at zero ellipsoid height to Earth-centered, Earth-fixed (ECEF) meters. These client-side conversions use floating point. Compare integer triples when checking implementations.
- Enforce the draft's component bounds and surface tolerance with exact integer arithmetic. The reported deviation is in square meters. It is not an altitude.
- Encode 16 bytes of `UpdateLocation` data for valid points. Decode a little-endian tag of 20 followed by three signed 32-bit coordinates. The decoder reports any trailing bytes that the draft ignores. Re-encoding omits those bytes. Call `checkLocation` on the decoded point to validate it.
- Compare two valid points using squared chord distance. [Reproduce a case where surface distance reverses the ranking](validator-location-ordering.md).

The proposal depends on Alpenglow migration and vote account changes. It separates enabling registration from making it mandatory. A passing result does not register a validator or establish eligibility. The separate [leader scheduling proposal](https://github.com/solana-foundation/solana-improvement-documents/pull/675) is outside this check.
