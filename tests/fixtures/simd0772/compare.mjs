// Offline adapter for other clients. The checked-in vectors are the only oracle.
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

const [mode, filter, ...extra] = process.argv.slice(2);
const load = file => JSON.parse(readFileSync(new URL(file, import.meta.url)));
const inputs = load("inputs.json");
const cases = load("cases.json").filter(c => filter === undefined || c.name === filter);
const print = value => console.log(JSON.stringify(value, null, 2));

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (!cases.length || extra.length || !["input", "expected", "check"].includes(mode)) {
  fail("Usage: node compare.mjs input|expected|check [case-name]");
}

if (mode === "input") {
  print({
    ...inputs,
    cases: cases.map(({ name, records, steps }) => ({
      name, records, steps: steps.map(({ vote }) => ({ vote })),
    })),
  });
} else if (mode === "expected") {
  print({ revision: inputs.revision, cases: cases.map(({ name, steps }) => ({ name, steps })) });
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
      for (const [field, expected] of Object.entries(step)) {
        if (!isDeepStrictEqual(got.steps[j]?.[field], expected)) {
          fail(`${name}, step ${j + 1}, ${field}: expected ${JSON.stringify(expected)}.`);
        }
      }
      count++;
    }
  }
  console.log(`Matched ${cases.length} case(s), ${count} step(s) at ${inputs.revision.slice(0, 7)}.`);
}
