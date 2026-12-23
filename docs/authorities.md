# Who can change a Solana application?

A wallet can approve the right transaction while the program behind it still has an upgrade key. A mint can have separate keys for creating tokens, freezing accounts and changing a transfer hook. Start with the public addresses your application depends on. Read those accounts together, inspect their permissions and compare them with your last approved release.

This tool reads public accounts. It does not connect to a wallet, sign messages, submit transactions or infer a signing algorithm from an address.

## Inspect one mainnet mint

Run these commands in an app with the [Capsules SDK](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/README.md#install-the-solana-sdk). In the Agent Kit checkout use `node cli/authorities.mjs` in place of `npx --no-install qavvi-authorities`. The first command reads Qavvi’s public mint from Solana mainnet and saves the raw account observation. The second replays it offline. Use a new filename each time.

```sh
mint=F1GWmp725bKSEuMkc2sqiMyrzR3WqdbsGsmYoR1mpump
npx --no-install qavvi-authorities scan "$mint" --save mint.json &&
  npx --no-install qavvi-authorities inspect "$mint" --record mint.json
```

For a fully offline first run, use the [saved mint record](https://github.com/qavvi/qavvi-agent-kit/blob/main/tests/fixtures/authorities/qavvi.json) in the repository.

```sh
node cli/authorities.mjs inspect "$mint" --record tests/fixtures/authorities/qavvi.json
```

At the recorded slot 484,765,545, the mint, freeze, metadata pointer and metadata update authorities were unset. The metadata pointer referenced the mint itself. That's a statement about the fields in one historical record. To inspect the program that implements those permissions, include its address as a separate target.

```sh
token_program=TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb
npx --no-install qavvi-authorities scan "$mint" "$token_program" --save dependencies.json
```

Use an [authority lock](authority-lock.md) to pin an approved set of addresses and permissions for subsequent release checks. Do not silently regenerate a baseline when a check fails.

## Read, replay and compare in JavaScript

The example uses the standalone SDK. From this repository, import `qavvi-agent-kit/solana/authorities`.

```js
import {
  authorityRpc, readAuthorities, readAuthorityBatch,
  inspectAuthorities, diffAuthorities,
} from "@qavvi/capsules/authorities";

const address = "F1GWmp725bKSEuMkc2sqiMyrzR3WqdbsGsmYoR1mpump";
const program = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const rpc = authorityRpc();
const [mint, executable] = await readAuthorityBatch({
  addresses: [address, program], rpc,
});
console.table(mint.report.authorities);
console.log(executable.report.programData, executable.report.codeSha256);

// In production, retain the reviewed observation in trusted storage.
const baseline = JSON.stringify(mint.snapshot);
const replay = inspectAuthorities(JSON.parse(baseline), { address });
const current = await readAuthorities({
  address, rpc, minContextSlot: replay.slot,
});
const diff = diffAuthorities(JSON.parse(baseline), current.snapshot, { address });
if (diff.changed || !diff.complete) {
  console.table(diff.changes);
  throw new Error("Review the observed authority configuration.");
}
```

- `readAuthorities` returns one `{ snapshot, report }` pair. `readAuthorityBatch` accepts one to ten public addresses and returns one pair per distinct input in first-seen order. Either the whole read succeeds or it throws.
- `authorityRpc(fetcher?, endpoint?, signal?)` defaults to the public mainnet RPC. The configured endpoint must use HTTPS. Keep credentials server-side. A custom `rpc(method, params)` adapter must return the decoded JSON-RPC **result**, preserving base64 tuples and numeric account sizes and slots.
- Each read checks [getGenesisHash](https://solana.com/docs/rpc/http/getgenesishash), then requests the addresses and their derived ProgramData addresses in one [getMultipleAccounts](https://solana.com/docs/rpc/http/getmultipleaccounts) call at finalized commitment. Each target shares the same reported slot. A different network requires both its independent genesis pin and a corresponding RPC endpoint.
- `inspectAuthorities(snapshot, options)` runs offline. Supply the expected account address independently. The default genesis pin is mainnet. An optional positive integer `minContextSlot` rejects earlier records.
- `diffAuthorities(before, after, options)` decodes both records against the same pins. It rejects backwards slots. Equal slots still compare every field. The minimum slot applies to the newer record. Use `beforePresent` and `afterPresent` to distinguish a missing role from an explicit null authority. A mint supply change sets `supplyChanged` separately and by itself leaves `changed` false.
- `authorityInventory(report)` projects a freshly decoded report into the exact field map used by the comparison. Decode raw snapshots first. A report provided by someone else can be edited.

## Coverage

| Account | Compared fields |
| --- | --- |
| [Upgradeable program](https://github.com/anza-xyz/solana-sdk/blob/master/loader-v3-interface/src/state.rs) | Loader owner, derived and stored ProgramData address, upgrade authority, deployment slot, allocated code length and SHA-256. The digest covers every byte after the 45-byte ProgramData header, including padding. A release file without that padding can have a different digest. |
| [SPL Token mint](https://github.com/solana-program/token/blob/main/interface/src/state.rs) | Program owner, mint and freeze authorities, and decimals. Total supply is a decimal string in base units. |
| [Token-2022 mint](https://github.com/solana-program/token-2022/blob/main/interface/src/extension/mod.rs) | The base mint fields plus the extension set, signing authorities, delegate and referenced addresses. This includes fee controls, closing, confidential transfer controls, interest rate, transfer hook, metadata, group membership, UI multiplier, pause and burn approval. |
| SPL Token or Token-2022 multisig | Program owner, threshold and each signer position. Repeated keys and thresholds above the number of positions generate warnings. |

Check `warnings` even when `complete` is true. Unknown extensions set `complete: false` and retain a digest of their bytes. Malformed supported layouts throw. `complete` means all local authority fields in this account were recognized. Linked accounts, actual signer identities, metadata text, fee rates, pause state and other operational settings are outside this comparison. Inspect referenced programs and multisigs separately.

## Trust and limits

RPC observations are unsigned. An RPC or file author can misrepresent account contents, address associations, slot and network. Genesis and slot checks catch inconsistent inputs. They cannot authenticate a provider. Every report has `consensusVerified: false`. Review a baseline through independent sources before pinning it. A matching observation cannot rule out a change between reads.

The built-in adapter allows two read methods, rejects redirects, applies a 12-second timeout per request and bounds the account response at 4 MiB. Split larger groups into separate reads and retain their individual slots. Each ProgramData account is limited to 3 MiB less 8 KiB, each mint to 128 KiB and each mint extension list to 64 records. Bound snapshot files at `maxAuthoritySnapshotBytes` before parsing JSON. With a custom adapter, enforce your own transport deadlines and byte limits.

The snapshot format uses `version: 1`, `address`, `genesisHash`, `slot`, `account` and `programData`. Each stored account has exactly `owner`, `executable`, `space` and `data: [text, "base64"]`. For a mint or multisig, `programData` is null. Do not store credentials or private keys in any of these files.
