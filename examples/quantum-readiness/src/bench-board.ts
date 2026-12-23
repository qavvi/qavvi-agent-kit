import assert from "node:assert/strict";
import { builderAddress } from "./devnet";

const url =
  "https://advent-api-preview-895734359079.us-east4.run.app/challenges/2";
export type Entry = {
  wallet: string;
  score: number;
  rank: number;
  username: string;
};
type Board = {
  id: number;
  rows: Entry[];
  updatedAt: string;
  total: number;
  def: { unit: string };
};
type State = {
  id: number;
  golf: Omit<Entry, "wallet" | "username">;
  cooldownUntil: string | null;
  missingPrerequisites: number[];
};
async function request<T>(path: string, body?: string): Promise<T> {
  const res = await fetch(url + path, {
    method: body ? "POST" : "GET",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: body
      ? { "content-type": "application/json" }
      : { "cache-control": "no-cache" },
    body,
  });
  if (!res.ok) throw new Error("Challenge service returned HTTP " + res.status);
  return (await res.json()) as T;
}
export function standings(g: Board, s: State) {
  const first = g.rows[0];
  assert(
    g.id === 2 && g.def.unit === "CU" && first?.rank === 1 && s.id === 2,
    "Unexpected challenge board",
  );
  assert(s.missingPrerequisites.length === 0 && s.golf && s.golf.rank > 0);
  assert(
    first.score <= s.golf.score && g.total >= s.golf.rank,
    "Inconsistent ranking",
  );
  const self = g.rows.find((r) => r.wallet === builderAddress);
  assert(
    self && self.rank === s.golf.rank && self.score === s.golf.score,
    "Board and player state disagree",
  );
  for (const e of [first, self])
    assert(Number.isSafeInteger(e.score) && e.score > 0);
  return {
    first,
    self,
    total: g.total,
    updatedAt: g.updatedAt,
    cooldownUntil: s.cooldownUntil,
  };
}
export async function readBoard() {
  const [g, s] = await Promise.all([
    request<Board>("/golf?limit=100&offset=0"),
    request<State>("/state?player=" + builderAddress),
  ]);
  return standings(g, s);
}
export function eligible(
  board: Awaited<ReturnType<typeof readBoard>>,
  units: number,
  improve = false,
) {
  return (
    Number.isSafeInteger(units) &&
    units > 0 &&
    board.cooldownUntil === null &&
    units < board.self.score &&
    (improve || units < board.first.score)
  );
}
export async function reportSignature(signature: string) {
  assert(/^[1-9A-HJ-NP-Za-km-z]{80,90}$/.test(signature));
  const result = await request<{
    passed: boolean;
    cooldownUntil?: string;
    message?: string;
  }>("/submit", JSON.stringify({ fields: { signature } }));
  console.log("Challenge response", JSON.stringify(result).slice(0, 1100));
  assert(
    result.passed === true,
    "Judge did not confirm a pass. Check this signature before proceeding.",
  );
  return result;
}
