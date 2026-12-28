// Offline adapter for other clients. The checked-in vectors are the only oracle.
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

const args = process.argv.slice(2);
const peer = args[0] === "--peer";
const [mode, filter, ...extra] = peer ? args.slice(1) : args;
const dir = new URL(peer ? "./peer/" : "./", import.meta.url);
const load = file => JSON.parse(readFileSync(new URL(file, dir)));
const inputs = load("inputs.json");
const cases = load("cases.json").filter(c => filter === undefined || c.name === filter);
const print = value => console.log(JSON.stringify(value, null, 2));
// Packet schedules are verifier inputs. Never ask another client to echo
// the schedule as evidence or send it the expected observations.
const inputStep = ({ vote, arrivals }) => arrivals === undefined ? { vote } : { vote, arrivals };
const expectedStep = ({ arrivals, ...observations }) => observations;

function fail(message) {
  console.error(message);
  process.exit(1);
}

const replay = peer && mode === "replay";
if (!cases.length || extra.length || (!replay && !["input", "expected", "check"].includes(mode))) {
  fail("Usage: node compare.mjs [--peer] input|expected|check [case-name], or --peer replay [case-name]");
}

if (mode === "input" || replay) {
  const vectors = {
    ...inputs,
    cases: cases.map(({ name, records, peers, steps }) => ({
      name, records, ...(peer ? { peers } : {}), steps: steps.map(inputStep),
    })),
  };
  // Other clients can export inputs and compare traces without installing the SDK.
  print(replay ? (await import("./peer/replay.mjs")).replayPeerCases(vectors) : vectors);
} else if (mode === "expected") {
  print({ revision: inputs.revision, cases: cases.map(({ name, steps }) => ({
    name, steps: steps.map(expectedStep),
  })) });
} else {
  let result;
  try {
    result = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    fail("Expected one JSON result on stdin.");
  }
  if (result?.revision !== inputs.revision) fail("Proposal revision differs.");
  if (!Array.isArray(result.cases) || result.cases.length !== cases.length) {
    fail(`Expected ${cases.length} case(s).`);
  }
  let count = 0;
  for (const [i, { name, steps }] of cases.entries()) {
    const got = result.cases[i];
    if (got?.name !== name) fail(`Expected ${name} at position ${i + 1}.`);
    if (!Array.isArray(got.steps) || got.steps.length !== steps.length) {
      fail(`${name} requires ${steps.length} step(s).`);
    }
    for (const [j, step] of steps.entries()) {
      for (const [field, expected] of Object.entries(expectedStep(step))) {
        if (!isDeepStrictEqual(got.steps[j]?.[field], expected)) {
          fail(`${name}, step ${j + 1}, ${field}: expected ${JSON.stringify(expected)}.`);
        }
      }
      count++;
    }
  }
  console.log(`Matched ${cases.length} case(s), ${count} step(s) at ${inputs.revision.slice(0, 7)}.`);
}
