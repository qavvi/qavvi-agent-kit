import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { inspectReadiness } from "../src/capsules/readiness-inspect.js";
import { TOKEN_PROGRAM_ID } from "../src/capsules/token.js";
import {
  deriveLaunchGuard,
  launchGuardAta,
  launchGuardToken2022,
  verifyGuardedSaleSettlement as verify,
} from "qavvi-agent-kit/solana/launch-guard";
import { guardedSettlementFixture as fixture } from "./helpers/guarded-settlement.mjs";

beforeEach((t) => {
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network access"),
  );
});

for (const typed of [false, true]) {
  for (const extended of [false, true]) {
    const program = extended ? launchGuardToken2022 : TOKEN_PROGRAM_ID;
    const name =
      (typed ? "v2 " : "legacy ") + (extended ? "Token-2022" : "SPL");
    test(
      name +
        " reconciles both trade legs and separates the vault floor from custody",
      () => {
        const input = fixture({ typed, extended });
        const { policy, terms, record, wire, condition } = input;
        const { buyer, seller } = terms;
        const { mint } = policy;
        const { guard, vault } = deriveLaunchGuard(policy);
        const tx = inspectReadiness(wire);
        const receipt = verify(input);
        assert(Object.isFrozen(receipt));
        assert.deepEqual(receipt, {
          evidence: "reported-balances",
          signaturesChecked: true,
          balancesMatched: true,
          executionVerified: false,
          finalityVerified: false,
          custodyVerified: false,
          version: typed ? 2 : "legacy",
          transactionId: tx.transactionId,
          slot: condition.slot,
          buyer,
          seller,
          mint,
          tokenProgram: program,
          source: launchGuardAta(seller, mint, program),
          destination: launchGuardAta(buyer, mint, program),
          guard,
          vault,
          lamports: "20000000",
          feeLamports: "10000",
          buyerDebitLamports: "20010000",
          amount: "1000000",
          decimals: 6,
          minLocked: "50000000",
          vaultBalance: "50000000",
        });
        // Token rows need not follow message order. Derive every position from
        // the signed wire even when additional matching keys are supplied.
        record.transactionId = tx.transactionId;
        record.accountKeys = tx.accountKeys;
        record.slot = String(condition.validUntilSlot);
        const m = record.meta;
        delete m.loadedAddresses;
        delete m.status;
        m.fee = String(m.fee);
        m.preBalances = m.preBalances.map(String);
        m.postBalances = m.postBalances.map(String);
        // Nonzero starting and remaining balances give the same net trade.
        m.preTokenBalances[0].uiTokenAmount.amount = "1000015";
        m.postTokenBalances[0].uiTokenAmount.amount = "15";
        m.preTokenBalances[1].uiTokenAmount.amount = "320";
        m.postTokenBalances[1].uiTokenAmount.amount = "1000320";
        m.preTokenBalances.reverse();
        m.postTokenBalances[1].uiTokenAmount.uiAmountString = "0";
        assert.deepEqual(verify(input), {
          ...receipt,
          slot: condition.validUntilSlot,
        });
        assert.equal(fetch.mock.callCount(), 0);
      },
    );
  }

  test((typed ? "v2" : "legacy") + " preserves only exact reported positions", () => {
    const input = fixture({ typed });
    const { record } = input;
    const baseline = verify(input);
    const inspect = (detail) => verify({ ...input, record: detail });
    assert.ok(!Object.hasOwn(baseline, "transactionIndex"));
    assert.deepEqual(inspect({ ...record, transactionIndex: null }), baseline);
    for (const transactionIndex of [0, 17, Number.MAX_SAFE_INTEGER]) {
      assert.deepEqual(inspect({ ...record, transactionIndex }), {
        ...baseline, transactionIndex,
      });
    }
    for (const transactionIndex of [
      undefined, "0", true, -0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, [], {},
    ]) assert.throws(() => inspect({ ...record, transactionIndex }));

    let reads = 0;
    assert.throws(() => inspect({
      ...record, get transactionIndex() { reads++; return 0; },
    }));
    assert.equal(reads, 0);
    assert.throws(() => inspect(Object.defineProperty({ ...record }, "transactionIndex", { value: 0 })));
    assert.throws(() => inspect({
      ...record, transactionIndex: 0, meta: { ...record.meta, transactionIndex: 1 },
    }));
    assert.throws(() => inspect({ ...record, transactionIndex: 0, slot: input.condition.validUntilSlot + 1 }));
  });

  test(
    (typed ? "v2" : "legacy") +
      " rechecks independent signer approvals, policy, conditions and quote",
    () => {
      const input = fixture({ typed });
      for (const change of [
        (x) => {
          x.policy.capAmount = "1";
        },
        (x) => {
          x.condition.requireNoPending = false;
        },
        (x) => {
          x.condition.expectedNonce = "1";
        },
        (x) => {
          x.terms.blockhash = x.policy.mint;
        },
        (x) => {
          x.terms.amount = "1";
        },
        (x) => {
          x.terms.lamports = "1";
        },
        (x) => {
          x.terms.decimals = 5;
        },
        (x) => {
          x.terms.seller = x.terms.buyer;
        },
        (x) => {
          x.record.version = typed ? "legacy" : 2;
        },
        (x) => {
          x.publicKeys = undefined;
        },
        (x) => {
          x.extra = true;
        },
      ]) {
        const changed = structuredClone(input);
        change(changed);
        assert.throws(() => verify(changed), change.toString());
      }
      if (typed) {
        const { publicKeys, ...missing } = input;
        assert.throws(() => verify(missing));
        assert.throws(() =>
          verify({
            ...input,
            publicKeys: { ...publicKeys, seller: publicKeys.buyer },
          }),
        );
      }
      for (const index of typed
        ? [100, 2000, input.wire.length - 1]
        : [1, 65, 400]) {
        const changed = structuredClone(input);
        // Editing both the supplied packet and the RPC bytes must still fail.
        changed.wire[index] ^= 1;
        changed.record.transaction[0] = Buffer.from(changed.wire).toString(
          "base64",
        );
        assert.throws(() => verify(changed));
      }
    },
  );
}

test("only an explicit zero fee limit accepts an instruction-only VM record", () => {
  const input = fixture({ typed: true });
  const m = input.record.meta;
  m.postBalances[0] += m.fee;
  m.fee = 0;
  assert.throws(() => verify(input), /fee/);
  input.maxFeeLamports = "0";
  const result = verify(input);
  assert.equal(result.feeLamports, "0");
  assert.equal(result.buyerDebitLamports, input.terms.lamports);
  m.computeUnitsConsumed = 200001;
  assert.throws(() => verify(input));
});

test("reject stale, ambiguous, failed, or unrelated records and extra legs", () => {
  const input = fixture();
  const [packet] = input.record.transaction;
  const { accountKeys } = inspectReadiness(input.wire);
  for (const patch of [
    { slot: input.condition.slot - 1 },
    { slot: input.condition.validUntilSlot + 1 },
    { slot: "01000" },
    { slot: 1000.5 },
    { version: 0 },
    { meta: null },
    { error: { code: 1 } },
    { transaction: [packet, "base58"] },
    { transaction: [packet + "\n", "base64"] },
    { transaction: [packet, "base64", true] },
    { transaction: fixture({ extended: true }).record.transaction },
    { signature: "other" },
    { transactionId: "other" },
    { accountKeys: accountKeys.toReversed() },
  ]) {
    assert.throws(() =>
      verify({ ...input, record: { ...input.record, ...patch } }),
    );
  }
  for (const patch of [
    { err: { InstructionError: [0, "InsufficientFunds"] } },
    { err: undefined },
    { status: { Ok: null, Err: null } },
    { status: { Ok: false } },
    { error: false },
    { accountKeys: accountKeys.slice(1) },
    { innerInstructions: null },
    { innerInstructions: [{ index: 0, instructions: [{}] }] },
    { loadedAddresses: { readonly: [input.terms.buyer], writable: [] } },
    { loadedAddresses: { readonly: [], writable: [input.terms.buyer] } },
    { rewards: [{ lamports: 1 }] },
    { returnData: { data: ["", "base64"] } },
  ]) {
    const meta = { ...input.record.meta, ...patch };
    assert.throws(() =>
      verify({ ...input, record: { ...input.record, meta } }),
    );
  }
  delete input.record.meta.innerInstructions;
  assert.throws(() => verify(input));
});

test("check buyer debit, seller credit, every other account and the trusted fee limit", () => {
  const input = fixture();
  for (const maxFeeLamports of [
    "0",
    "9999",
    "010000",
    10000,
    "18446744073709551616",
    undefined,
  ]) {
    assert.throws(() => verify({ ...input, maxFeeLamports }));
  }
  for (let i = 0; i < input.record.meta.postBalances.length; i++) {
    const changed = structuredClone(input);
    changed.record.meta.postBalances[i]++;
    assert.throws(() => verify(changed), /payment/);
  }
  for (const change of [
    (m) => {
      m.postBalances[0]++;
      m.postBalances[1]--;
    },
    (m) => {
      m.postBalances[0] += m.fee;
      m.postBalances[1] -= m.fee;
    },
    (m) => {
      m.preBalances[2] = m.postBalances[2] = 0;
    },
    (m) => {
      m.preBalances.pop();
    },
    (m) => {
      delete m.postBalances[3];
    },
    (m) => {
      m.postBalances.push(0);
    },
    (m) => {
      m.fee++;
      m.postBalances[0]--;
    },
    (m) => {
      m.fee--;
    },
  ]) {
    const changed = structuredClone(input);
    change(changed.record.meta);
    assert.throws(() => verify(changed), change.toString());
  }
});

test("require canonical, lossless raw amounts, including large u64 strings", () => {
  const input = fixture();
  const m = input.record.meta;
  const large = 9007199254740993n;
  m.preBalances[0] = String(large);
  m.postBalances[0] = String(large - 20010000n);
  m.preTokenBalances[2].uiTokenAmount.amount = String(large);
  m.postTokenBalances[2].uiTokenAmount.amount = String(large);
  assert.equal(verify(input).vaultBalance, String(large));
  for (const invalid of [
    -0,
    -1,
    1.5,
    Number(large),
    "000",
    "-1",
    "1e2",
    "18446744073709551616",
  ]) {
    const bad = structuredClone(input);
    const meta = bad.record.meta;
    meta.preBalances[5] = meta.postBalances[5] = invalid;
    assert.throws(() => verify(bad));
    const badFee = structuredClone(input);
    badFee.record.meta.fee = invalid;
    assert.throws(() => verify(badFee));
  }
  // Valid individual u64s cannot collectively exceed the mint's total supply.
  m.preTokenBalances[2].uiTokenAmount.amount = "18446744073709551615";
  m.postTokenBalances[2].uiTokenAmount.amount = "18446744073709551615";
  assert.throws(() => verify(input), /token balance/);
});

test("every pre/post token row must match its signed account, owner, mint, program and precision", () => {
  const input = fixture({ extended: true });
  for (const side of ["preTokenBalances", "postTokenBalances"]) {
    for (const change of [
      (rows) => rows.pop(),
      (rows) => rows.push(rows[0]),
      (rows) => {
        rows[0] = rows[1];
      },
      (rows) => {
        rows[0].accountIndex = String(rows[0].accountIndex);
      },
      (rows) => {
        rows[1].accountIndex = 0;
      },
      (rows) => {
        rows[2].accountIndex = 10;
      },
      (rows) => {
        rows[0].owner = input.terms.buyer;
      },
      (rows) => {
        rows[1].owner = input.terms.seller;
      },
      (rows) => {
        rows[2].owner = input.policy.creator;
      },
      (rows) => {
        rows[0].mint = input.terms.seller;
      },
      (rows) => {
        rows[1].programId = TOKEN_PROGRAM_ID;
      },
      (rows) => {
        rows[2].uiTokenAmount.decimals = 7;
      },
      (rows) => {
        rows[0].uiTokenAmount.amount = Number(rows[0].uiTokenAmount.amount);
      },
      (rows) => {
        rows[0].uiTokenAmount.amount = "0" + rows[0].uiTokenAmount.amount;
      },
      (rows) => {
        rows[1].uiTokenAmount.amount = "18446744073709551616";
      },
    ]) {
      const changed = structuredClone(input);
      change(changed.record.meta[side]);
      assert.throws(() => verify(changed), change.toString());
    }
  }
});

test("reject partial delivery, one-sided deltas, vault changes and an unchanged vault below the floor", () => {
  const input = fixture({ typed: true, extended: true });
  for (const [source, destination, vaultBefore, vaultAfter] of [
    ["1", "999999", "50000000", "50000000"],
    ["1", "1000000", "50000000", "50000000"],
    ["0", "999999", "50000000", "50000000"],
    ["0", "1000000", "50000000", "50000001"],
    ["0", "1000000", "50000001", "50000000"],
    ["0", "1000000", "49999999", "49999999"],
  ]) {
    const changed = structuredClone(input);
    const { preTokenBalances: pre, postTokenBalances: post } =
      changed.record.meta;
    post[0].uiTokenAmount.amount = source;
    post[1].uiTokenAmount.amount = destination;
    pre[2].uiTokenAmount.amount = vaultBefore;
    post[2].uiTokenAmount.amount = vaultAfter;
    assert.throws(() => verify(changed), /delivery|vault/);
  }
});

test("untrusted record accessors cannot override validated values", () => {
  for (const select of [
    (m) => [m, "fee"],
    (m) => [m.postBalances, "1"],
    (m) => [m.preTokenBalances[0].uiTokenAmount, "amount"],
  ]) {
    const input = fixture();
    const [target, name] = select(input.record.meta);
    const value = target[name];
    let calls = 0;
    Object.defineProperty(target, name, {
      get() {
        calls++;
        return value;
      },
    });
    assert.throws(() => verify(input));
    assert.equal(calls, 0);
  }
});
