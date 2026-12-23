import { expect, test } from "bun:test";
import { eligible, standings } from "./bench-board";
import { checkSimulation, transferLimit } from "./bench";
import { builderAddress } from "./devnet";

const first = { wallet: "other", username: "Leader", rank: 1, score: 163641 };

test("size the requested limit from the measured spend with a rounded-up margin", () => {
  expect(transferLimit(167059)).toBe(183765);
  expect(transferLimit(167950)).toBe(184745);
  expect(transferLimit(1_350_000)).toBe(1_400_000);
  for (const invalid of [-1, 0, 1.2, Number.NaN, Infinity, 1_400_001])
    expect(() => transferLimit(invalid)).toThrow();
});
const self = {
  wallet: builderAddress,
  username: "Qavvi",
  rank: 2,
  score: 167950,
};
const board = {
  id: 2,
  def: { unit: "CU" },
  rows: [first, self],
  total: 2,
  updatedAt: "2026-12-23T06:58:06.038Z",
};
const state = {
  id: 2,
  golf: { rank: self.rank, score: self.score },
  cooldownUntil: null,
  missingPrerequisites: [],
};

test("standings identifies the builder by address and retains board metadata", () => {
  const renamed = { ...self, username: "New display name" };
  expect(standings({ ...board, rows: [first, renamed] }, state)).toEqual({
    first,
    self: renamed,
    total: board.total,
    updatedAt: board.updatedAt,
    cooldownUntil: null,
  });
  const impostor = { ...self, wallet: "different" };
  expect(() =>
    standings({ ...board, rows: [first, impostor] }, state),
  ).toThrow();
});

test("standings rejects a different challenge, unit, or missing prerequisite", () => {
  expect(() => standings({ ...board, id: 3 }, state)).toThrow();
  expect(() => standings(board, { ...state, id: 3 })).toThrow();
  expect(() =>
    standings({ ...board, def: { unit: "bytes" } }, state),
  ).toThrow();
  expect(() =>
    standings(board, { ...state, missingPrerequisites: [1] }),
  ).toThrow();
});

test("standings rejects a missing leader or inconsistent player state", () => {
  expect(() => standings({ ...board, rows: [self] }, state)).toThrow();
  for (const golf of [
    { ...state.golf, rank: self.rank + 1 },
    { ...state.golf, score: self.score - 1 },
  ]) {
    expect(() => standings(board, { ...state, golf })).toThrow();
  }
});

test("first place requires beating the earliest score, even on a tied board", () => {
  const current = standings(board, state);
  expect(eligible(current, first.score - 1)).toBe(true);
  expect(eligible(current, first.score)).toBe(false);
  expect(eligible(current, first.score + 1)).toBe(false);
  const tied = standings(
    { ...board, rows: [first, { ...self, score: first.score }] },
    { ...state, golf: { rank: self.rank, score: first.score } },
  );
  expect(eligible(tied, first.score, true)).toBe(false);
  expect(eligible(tied, first.score - 1)).toBe(true);
});

test("an explicit improvement run still needs a personal best", () => {
  const current = standings(board, state);
  expect(eligible(current, self.score - 1)).toBe(false);
  expect(eligible(current, self.score - 1, true)).toBe(true);
  expect(eligible(current, self.score, true)).toBe(false);
  expect(eligible(current, self.score + 1, true)).toBe(false);
});

test("a current judge cooldown blocks both modes, including a winning score", () => {
  const cooldownUntil = new Date(Date.now() + 60_000).toISOString();
  const waiting = standings(board, { ...state, cooldownUntil });
  expect(waiting.cooldownUntil).toBe(cooldownUntil);
  expect(eligible(waiting, first.score - 1)).toBe(false);
  expect(eligible(waiting, first.score - 1, true)).toBe(false);
});

test("invalid CU measurements cannot qualify", () => {
  const current = standings(board, state);
  for (const score of [
    0,
    -1,
    1.5,
    NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    expect(eligible(current, score, true)).toBe(false);
    const leader = { ...first, score };
    expect(() =>
      standings({ ...board, rows: [leader, self] }, state),
    ).toThrow();
  }
});

const source = "EXbee4D59MLbAHMX5PDdJ34AhNESujqir4ufMjrEZtG2";
const destination = "Bystsiw6FT6aespKoUznnQFvSK7KyTfGf2VmLmuH15LF";
const trial = { units: 163640, instructions: [], validUntil: 536050000n };
const info = { source, destination, lamports: 1_000_000n };
const transfer = {
  program: "system",
  programId: "11111111111111111111111111111111",
  parsed: { type: "transfer", info },
};
const group = { index: 2n, instructions: [transfer] };
const simulation = {
  err: null,
  unitsConsumed: BigInt(trial.units),
  innerInstructions: [group],
};

test("simulation checks accept only the expected payment and matching compute", () => {
  expect(() => checkSimulation(simulation, trial, source)).not.toThrow();
  for (const change of [
    { err: "InvalidArgument" },
    { unitsConsumed: undefined },
    { unitsConsumed: simulation.unitsConsumed + 1n },
  ]) {
    expect(() =>
      checkSimulation({ ...simulation, ...change }, trial, source),
    ).toThrow();
  }
});

test("simulation checks reject extra calls and wrong instruction positions", () => {
  for (const innerInstructions of [
    undefined,
    [],
    [group, group],
    [{ ...group, index: 1n }],
    [{ ...group, instructions: [] }],
    [{ ...group, instructions: [transfer, transfer] }],
  ]) {
    expect(() =>
      checkSimulation({ ...simulation, innerInstructions }, trial, source),
    ).toThrow();
  }
});

test("simulation checks reject a changed program, transfer type, wallet, target, or amount", () => {
  for (const instruction of [
    { ...transfer, programId: "different" },
    { ...transfer, parsed: { ...transfer.parsed, type: "withdraw" } },
    ...[
      { source: builderAddress },
      { destination: builderAddress },
      { lamports: 999_999n },
      { lamports: 1_000_001n },
    ].map((change) => ({
      ...transfer,
      parsed: { ...transfer.parsed, info: { ...info, ...change } },
    })),
  ]) {
    const innerInstructions = [{ ...group, instructions: [instruction] }];
    expect(() =>
      checkSimulation({ ...simulation, innerInstructions }, trial, source),
    ).toThrow();
  }
});
