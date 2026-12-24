// Synthetic observations only. Use the same deterministic signed packets
// as the launch rehearsal, but derive the expected trader ATAs independently.
import { rehearseLaunchGuard } from "../../cli/launch-guard.mjs";
import { inspectReadiness } from "../../src/capsules/readiness-inspect.js";
import { TOKEN_PROGRAM_ID } from "../../src/capsules/token.js";
import { deriveLaunchGuard, launchGuardAta } from "../../src/launch-guard.mjs";

const samples = new Map();

export function guardedSettlementFixture({
  typed = false,
  extended = false,
} = {}) {
  if (!samples.has(extended))
    samples.set(extended, rehearseLaunchGuard(extended));
  const demo = samples.get(extended);
  const { policy, condition } = demo;
  const terms = typed ? demo.typedTerms : demo.terms;
  const wire = typed ? demo.typed : demo.classic;
  const { accountKeys, version } = inspectReadiness(wire);
  const { guard, vault } = deriveLaunchGuard(policy);
  const { buyer, seller, decimals } = terms;
  const { mint, tokenProgram = TOKEN_PROGRAM_ID } = policy;
  const source = launchGuardAta(seller, mint, tokenProgram);
  const destination = launchGuardAta(buyer, mint, tokenProgram);
  const row = (account, owner, amount) => ({
    accountIndex: accountKeys.indexOf(account),
    owner,
    mint,
    programId: tokenProgram,
    uiTokenAmount: { amount: String(amount), decimals },
  });
  const fee = 10000;
  const preBalances = accountKeys.map((key) =>
    key === buyer ? 100000000 : 2039280,
  );
  const postBalances = [...preBalances];
  postBalances[accountKeys.indexOf(buyer)] -= Number(terms.lamports) + fee;
  postBalances[accountKeys.indexOf(seller)] += Number(terms.lamports);
  const record = {
    slot: condition.slot,
    version,
    transaction: [Buffer.from(wire).toString("base64"), "base64"],
    meta: {
      err: null,
      status: { Ok: null },
      fee,
      preBalances,
      postBalances,
      preTokenBalances: [
        row(source, seller, terms.amount),
        row(destination, buyer, 0),
        row(vault, guard, condition.minLocked),
      ],
      postTokenBalances: [
        row(source, seller, 0),
        row(destination, buyer, terms.amount),
        row(vault, guard, condition.minLocked),
      ],
      loadedAddresses: { readonly: [], writable: [] },
      innerInstructions: [],
      rewards: [],
    },
  };
  return structuredClone({
    policy,
    condition,
    terms,
    wire,
    record,
    maxFeeLamports: String(fee),
    ...(typed ? { publicKeys: demo.keys } : {}),
  });
}
