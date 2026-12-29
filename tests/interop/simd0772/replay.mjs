// Offline replay after a separate fetch. No expected observations go to a client.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { replayPeerCases } from "../../fixtures/simd0772/peer/replay.mjs";

const load = path => JSON.parse(readFileSync(new URL(path, import.meta.url)));
const fixtures = "../../fixtures/simd0772/peer/";
const inputs = load(fixtures + "inputs.json");
const cases = load(fixtures + "cases.json");
const late = cases.find(c => c.name === "late-proof-across-rotation");
const negative = cases.find(c => c.name === "signature-only-valid-with-next-key");

// Isolate the last vote. Epoch 12's own slot-1204 vote needs B1, so changing
// its record in the full sequence would also change the earlier proof.
const pair = map => structuredClone({ 11: map[11], 12: map[12] });
const direct = {
  name: "historical-key-only", records: pair(late.records), peers: pair(late.peers),
  steps: [{ ...late.steps[2], lastSlot: inputs.votes[11].slot }],
};
const stable = structuredClone(direct);
stable.name = "no-rotation";
const owner = epoch => stable.records[epoch].find(([id]) => id === "B");
assert.deepEqual([owner(11)[1], owner(12)[1]], ["B0", "B1"]);
owner(12)[1] = owner(11)[1];

const scenarios = [late, direct, stable, negative];
export const vectors = {
  ...inputs,
  cases: scenarios.map(({ name, records, peers, steps }) => ({
    name, records, peers, steps: steps.map(({ vote }) => ({ vote })),
  })),
};
export const expected = {
  revision: inputs.revision, cases: scenarios.map(({ name, steps }) => ({ name, steps })),
};

// The registry's locked dependencies include hex. Transcode bytes only,
// leaving header checks, identity resolution and assembly to the Rust example.
export function registryInput({ genesisHash, ...data }) {
  const hex = text => {
    const bytes = Buffer.from(text, "base64");
    assert.equal(bytes.toString("base64"), text);
    return bytes.toString("hex");
  };
  const copy = structuredClone(data);
  for (const key of Object.keys(copy.publicKeys)) copy.publicKeys[key] = hex(copy.publicKeys[key]);
  for (const vote of Object.values(copy.votes)) vote.datagrams = vote.datagrams.map(hex);
  return copy;
}

const nyk = {
  repo: "0xNyk/simd-0772-verifier", rev: "ec45f9b6b1d9b7ea670bc88217e86e234e1f1847",
  dir: "nyk", crate: ".", adapter: fixtures + "qavvi_peer.rs",
};
const registry = {
  repo: "socialitehermit/pq-vote-registry", rev: "38b2e871fa33d70b6bbceb16dc84b3ae55e88759",
  dir: "sdk", crate: "verifier-sdk", adapter: "qavvi_registry.rs",
};
function client(work, { repo, rev, dir, crate, adapter }, input) {
  const root = join(work, dir);
  const cwd = join(root, crate);
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  if (!input) {
    mkdirSync(root);
    git("init", "--quiet");
    git("fetch", "--quiet", "--no-tags", "--depth=1", "https://github.com/" + repo + ".git", rev);
    git("checkout", "--quiet", "--detach", rev);
  }
  assert.equal(git("rev-parse", "HEAD"), rev);
  assert.equal(git("status", "--porcelain", "--untracked-files=no"), "", repo + " has tracked changes");
  if (!input) {
    execFileSync("cargo", ["fetch", "--locked"], { cwd, stdio: "inherit" });
    return;
  }
  const example = adapter.split("/").at(-1);
  mkdirSync(join(cwd, "examples"), { recursive: true });
  copyFileSync(new URL(adapter, import.meta.url), join(cwd, "examples", example));
  const out = execFileSync("cargo", [
    "run", "--quiet", "--locked", "--offline", "--example", example.slice(0, -3),
  ], {
    cwd, input: JSON.stringify(input), stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, CARGO_INCREMENTAL: "0", CARGO_PROFILE_DEV_DEBUG: "0" },
  });
  return JSON.parse(out);
}

export function compare(actual) {
  assert.equal(actual.revision, expected.revision);
  assert.equal(actual.cases.length, expected.cases.length);
  const differences = [];
  for (const [i, { name, steps }] of expected.cases.entries()) {
    const got = actual.cases[i];
    assert.equal(got.name, name);
    assert.equal(got.steps.length, steps.length);
    for (const [j, reference] of steps.entries()) {
      const { signatureValid, ...observed } = got.steps[j];
      assert.deepEqual(Object.keys(observed).sort(), Object.keys(reference).sort());
      assert.equal(observed.vote, reference.vote);
      assert.equal(signatureValid.length, 2);
      for (const value of signatureValid) assert.equal(typeof value, "boolean");
      for (const [field, value] of Object.entries(reference)) {
        if (!isDeepStrictEqual(observed[field], value)) {
          differences.push({ name, step: j + 1, field, expected: value, observed: observed[field] });
        }
      }
    }
  }
  return differences;
}

if (import.meta.main) {
  const [mode, path, ...extra] = process.argv.slice(2);
  if (!path || extra.length || !["prepare", "compare", "check-recording"].includes(mode)) {
    throw Error("Usage: node replay.mjs prepare|compare|check-recording <work-directory>");
  }
  const work = resolve(path);
  if (mode === "prepare") {
    client(work, nyk);
    client(work, registry);
    process.exit(0);
  }
  const js = replayPeerCases(vectors);
  const rust = client(work, nyk, vectors);
  assert.deepEqual(js, expected, "Qavvi trace differs from the fixtures");
  assert.deepEqual(rust, expected, "0xNyk trace differs from the fixtures");
  const sdk = client(work, registry, registryInput(vectors));
  const differences = compare(sdk);
  console.log(JSON.stringify({ nyk: nyk.rev, registry: registry.rev, js, rust, sdk, differences }, null, 2));
  console.error(`Registry SDK differs from the fixtures in ${differences.length} fields.`);
  if (mode === "compare") {
    if (differences.length) process.exitCode = 1;
  } else {
    assert.deepEqual(sdk, load("./registry-observed.json"), "Registry SDK recording changed");
  }
}
