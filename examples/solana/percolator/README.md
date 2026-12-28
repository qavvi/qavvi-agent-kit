# Same price. Same update slot. Different answer.

Two after-hours markets report the same mark at slot **1105**. At **1151**, an app asks whether each underlying publication is at most **150 slots** old. Can it decide using just the mark, the update slot and the market's staleness limit?

| Input at the last update | Older base | Fresh base |
| --- | ---: | ---: |
| Base price in millionths | 1,000,000 | 1,000,000 |
| Quote price in millionths | 999,999 | 999,999 |
| Adapter decision in millionths | **1,000,001** | **1,000,001** |
| Last update slot | 1105 | 1105 |
| Core age limit | 100 slots | 100 slots |
| Base publication slot | 1000 | 1105 |
| Quote publication slot | 1105 | 1105 |
| Base age at 1151 | **151 slots** | **46 slots** |
| Last slot within both age limits | 1150 | 1205 |
| Proposed check at slot 1151 | **Expired** | **Within budget** |

A new quote can move the ratio while the base feed stays silent. Even identical results from the adapter can require opposite decisions. An app needs the age of each input used to produce the mark, or a reliable bound on that age.

This is a reproducible design proposal for [Percolator issue 468](https://github.com/aeyakovenko/percolator-lean/issues/468). It uses synthetic inputs to the [upstream Lean adapter](https://github.com/aeyakovenko/percolator-lean/blob/1ca436a9cfbe688bbb1c8f89a90acb5bc5bb0419/Percolator/Oracle/Impl/AdapterCrankPlan.lean). It makes no claim of a live trade, a reachable on-chain history or a change to Percolator.

## Run the example

From this repository's root with Node 22 or 24. No installs, RPC calls or wallet required.

```sh
node examples/solana/percolator/deadline.mjs
node examples/solana/percolator/age.mjs 100 5 150
node --test tests/percolator-*.test.mjs
```

[MarkAge.lean](MarkAge.lean) evaluates the upstream decision function. [deadline.mjs](deadline.mjs) independently demonstrates the age calculation on those timestamps. The tests cover both endpoints, a quote-only refresh, the opposite ordering of the feeds, small exhaustive schedules and unsigned 64-bit boundaries.

## What to change

1. Keep the time of the last market update for [funding and price movement](https://github.com/aeyakovenko/percolator-lean/blob/1ca436a9cfbe688bbb1c8f89a90acb5bc5bb0419/Percolator/Core/Impl/NewPrice.lean#L66-L119).
2. Bind each publication to the adapter decision that actually used it. For a stored average, retain the publication that last updated it. A new look at the same feed proves only that someone looked.
3. For slot feeds, check all three deadlines before adding risk. A new quote can extend its own deadline. It cannot extend the deadline of an unchanged base.

```text
last usable slot = min(
  last market update + market staleness limit,
  base publication   + app age budget,
  quote publication  + app age budget
)
```

The comparison includes the last usable slot. Inputs to the JavaScript check are canonical decimal strings, already authenticated by the caller and from the same decision. It checks order, rejects future inputs and caps derived slots at the largest representable slot. A real integration must verify provenance and enforce the bound at execution if it requires an on-chain guarantee.

**If the exact base timestamp is missing**, `conservativeRatioBound` works from the average update used at the crank and a verified feed-age guarantee. An update at 1005 with a maximum source age of 5 means the publication was at least slot 1000. That certifies the age budget through 1150. After that, ask for better evidence. The actual publication could have been more recent.

**Keep exits in view.** Core pairs its [young-price rule](https://github.com/aeyakovenko/percolator-lean/blob/1ca436a9cfbe688bbb1c8f89a90acb5bc5bb0419/Percolator/Core/Audit/Portfolio.lean#L231-L239) with the [age test for starting wind-down](https://github.com/aeyakovenko/percolator-lean/blob/1ca436a9cfbe688bbb1c8f89a90acb5bc5bb0419/Percolator/Core/Audit/Cranks.lean#L180-L187). Shortening only the first test in Core would leave slots **1151 to 1205** outside both age tests in this example. That 55-slot gap is hypothetical. An app can gate new risk without changing either Core rule. A protocol change would need to preserve an exit path and address the consequences of letting anyone start wind-down earlier. The age test alone grants no authority to invoke it.

## What the bounds mean

Let S be Core's staleness limit, F the adapter feed-age limit and B the app's age budget. The following table uses slot feeds. In the example S is 100, F is 5 and B is 150.

| Age being bounded at observation | Upper bound | Example |
| --- | ---: | ---: |
| Live base or live quote used at the crank | F + S | 105 slots |
| Time since the last after-hours average update | 2S | 200 slots |
| Last publication that updated that average, given its origin | F + 2S | 205 slots |

The old base was published at 1000, entered the average at 1005 and was still usable by the adapter at 1105. The quote changed from 1,000,000 to 999,999. Core's age clock can then run to 1205 if the mark was accepted and remains unchanged. The sample budget of 150 is a design choice. It is independent of Percolator's defaults.

The calculator also works backward. For the worst-case after-hours bound to fit B, require F ≤ B and S ≤ floor((B - F) / 2). With these inputs, **72** slots works and **73** exceeds the budget. This arithmetic alone does not determine whether a market configuration is valid or desirable.

## Proof scope

- `liveSlots`, `hybridMovedAt` and `pythAtCrank` use the upstream [adapter theorem](https://github.com/aeyakovenko/percolator-lean/blob/1ca436a9cfbe688bbb1c8f89a90acb5bc5bb0419/Percolator/Oracles/Proofs/AdapterCrank.lean#L169) and [Core's Young predicate](https://github.com/aeyakovenko/percolator-lean/blob/1ca436a9cfbe688bbb1c8f89a90acb5bc5bb0419/Percolator/Core/Audit/Positions.lean#L78-L79). `Linked` assumes a matching successful decision, clock, staleness setting and young market.
- `hybridSlots` additionally requires evidence that the publication behind the last average update was within F at that update. `conservativeBase` uses the earliest such slot if the exact publication is unavailable. Earlier observations can still influence a smoothed value.
- `noMarkOnlyRule` compares two actual adapter decisions on synthetic inputs. `noRenewal` and `quoteNoRenewal` cover the proposed policy. `oneSidedGap` uses the upstream wind-down arithmetic. None establishes the linkage for every [Fed history](https://github.com/aeyakovenko/percolator-lean/blob/1ca436a9cfbe688bbb1c8f89a90acb5bc5bb0419/Percolator/Oracles/Audit/PriceFromTheFeed.lean).
- Pyth uses Unix seconds at read time, including a 30-second future tolerance. Keep a separate wall-clock check. Slots alone give no later upper bound in seconds. The pair calculator accepts slot feeds only.

## Recheck in Lean

The [CI workflow](../../../.github/workflows/percolator-age.yml) pins Percolator, Lean 4.36.0 and the upstream Lean SVM dependency. With Git and the matching Lean toolchain installed, run from this repository's root.

```sh
proof="$PWD/examples/solana/percolator/MarkAge.lean"
dir="$(mktemp -d)"
git clone https://github.com/aeyakovenko/percolator-lean.git "$dir/upstream"
cd "$dir/upstream"
git checkout --detach 1ca436a9cfbe688bbb1c8f89a90acb5bc5bb0419
lake build Percolator.Oracles.Proofs.AdapterCrank Percolator.Core.Proofs.Cranks
lake env lean -DwarningAsError=true "$proof"
```

## Prior work

[Issue 468](https://github.com/aeyakovenko/percolator-lean/issues/468) identifies the stacked clocks. [dcccrypto's analysis](https://github.com/aeyakovenko/percolator-lean/issues/405#issuecomment-8032115692) discusses the average update time. Their [proposed change for issue 464](https://github.com/dcccrypto/percolator-lean-1/pull/2) addresses repeated unchanged marks and [notes the moving-quote case](https://github.com/aeyakovenko/percolator-lean/issues/464#issuecomment-8144226017). Qavvi's example tests what information a consumer needs even when a mark genuinely moves.
