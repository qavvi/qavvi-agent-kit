import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const folder = new URL("./fixtures/simd0772/", import.meta.url);
const load = name => JSON.parse(readFileSync(new URL(name, folder)));
const cases = load("cases.json");
const inputs = load("inputs.json");
const script = fileURLToPath(new URL("compare.mjs", folder));
const late = "late-proof-across-rotation";

function run(mode, input, name) {
  return spawnSync(process.execPath, [script, mode, ...(name ? [name] : [])], {
    encoding: "utf8",
    input,
  });
}

test("other clients get all packets and vote order without expected results", () => {
  const replay = JSON.parse(run("input").stdout);
  assert.deepEqual(replay, {
    ...inputs,
    cases: cases.map(({ name, records, steps }) => ({
      name, records, steps: steps.map(({ vote }) => ({ vote })),
    })),
  });
  const expected = run("expected").stdout;
  assert.deepEqual(JSON.parse(expected), {
    revision: inputs.revision,
    cases: cases.map(({ name, steps }) => ({ name, steps })),
  });
  const checked = run("check", expected);
  assert.equal(checked.status, 0, checked.stderr);
  assert.match(checked.stdout, /10 step/);
});

test("compare a single client trace and locate the first difference", () => {
  const replay = JSON.parse(run("input", undefined, late).stdout);
  assert.equal(replay.cases.length, 1);
  const [item] = replay.cases;
  assert.deepEqual(item.steps.map(s => replay.votes[s.vote].slot), ["1050", "1204", "1199"]);
  const expected = run("expected", undefined, late).stdout;
  assert.equal(run("check", expected, late).status, 0);
  assert.equal(run("check", expected).status, 1);
  const result = JSON.parse(expected);
  result.cases[0].steps[1].lastSlot = "1204";
  const check = run("check", JSON.stringify(result), late);
  assert.equal(check.status, 1);
  assert.match(check.stderr, /late-proof-across-rotation, step 2, lastSlot/);
});

test("reject a missing repeat, a different revision or an unreadable result", () => {
  const result = JSON.parse(run("expected").stdout);
  result.cases.find(c => c.name.includes("repeated-vote")).steps.pop();
  assert.match(run("check", JSON.stringify(result)).stderr, /repeated-vote requires 2/);
  result.revision = "other";
  assert.match(run("check", JSON.stringify(result)).stderr, /revision differs/);
  assert.equal(run("check", "{").status, 1);
  assert.equal(run("input", undefined, "unknown").status, 1);
});
