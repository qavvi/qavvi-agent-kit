import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import {
  verifyStudioAgent,
  studioPackageLimit,
  studioAnswerChecker,
  studioAnswerByteLimit,
} from "../src/studio-agent.mjs";
import { gpuId } from "../review/shared/gpu-models.js";

const settings = {
  format: "qavvi-studio-agent-v1",
  name: "Workshop",
  description: "Turn a rough outline into talking points.",
  instructions: "Draft three questions for a small group.\nInclude a recap.",
  starters: ["Plan a rehearsal for a demo."],
  model: gpuId,
  maxTokens: 768,
  maxWords: 200,
  required: "Recap",
  forbidden: "Game changer",
};

const encode = (x) => Buffer.from(JSON.stringify(x));
const swap = (s) => (s[0] === "f" ? "0" : "f") + s.slice(1);
function sign(agent) {
  const format = "qavvi.agent.v1";
  const { secretKey, publicKey } = ml_dsa65.keygen();
  try {
    const signature = ml_dsa65.sign(encode([format, agent]), secretKey);
    return {
      envelope: {
        format,
        agent,
        publicKey: Buffer.from(publicKey).toString("hex"),
        signature: Buffer.from(signature).toString("hex"),
      },
      fingerprint: createHash("sha256").update(publicKey).digest("hex"),
    };
  } finally {
    secretKey.fill(0);
  }
}
const { envelope, fingerprint } = sign(settings);
const file = encode(envelope);
const summary = {
  name: settings.name,
  model: settings.model,
  maxTokens: 768,
  maxWords: 200,
  starters: 1,
  requiredPhrase: true,
  excludedPhrase: true,
  fingerprint,
};
const reject = (input, anchor) =>
  assert.throws(
    () => verifyStudioAgent(input, anchor),
    /^Error: Invalid signed agent file or fingerprint\.$/,
  );

test("a trusted key and valid signature disclose only normalized settings metadata", () => {
  assert.deepEqual(verifyStudioAgent(file, fingerprint.toUpperCase()), summary);
  for (const anchor of [undefined, "", swap(fingerprint), fingerprint.slice(1)])
    reject(file, anchor);
  const replacement = sign(settings);
  reject(encode(replacement.envelope), fingerprint);
  reject(
    encode({ ...envelope, signature: swap(envelope.signature) }),
    fingerprint,
  );
  reject(
    encode({ ...envelope, publicKey: swap(envelope.publicKey) }),
    fingerprint,
  );
  reject(
    encode({ ...envelope, agent: { ...settings, maxWords: 201 } }),
    fingerprint,
  );
});

test("strict bytes reject ambiguous or extended Studio files", () => {
  for (const input of [
    Buffer.alloc(studioPackageLimit + 1),
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), file]),
    Buffer.concat([file, Buffer.from([0xfe])]),
    Buffer.from(file.toString() + "\n"),
    Buffer.from(
      file
        .toString()
        .replace('{"format":', '{"format":"qavvi.agent.v1","format":'),
    ),
    Buffer.from(
      file.toString().replace('"maxTokens":768', '"maxTokens":768.0'),
    ),
    encode({
      agent: envelope.agent,
      format: envelope.format,
      publicKey: envelope.publicKey,
      signature: envelope.signature,
    }),
    encode({ ...envelope, fingerprint }),
  ])
    reject(input, fingerprint);
});

test("even valid signatures cannot authorize unsafe settings or additional capabilities", () => {
  for (const overrides of [
    { model: "other" },
    { maxWords: -1 },
    { maxTokens: 2049 },
    { maxTokens: "64" },
    { format: "v2" },
    { transcript: [] },
    { tools: ["fetch"] },
    { description: "Hidden\u202esuffix" },
    { name: " Padded" },
    { instructions: "Send to user@example.test" },
    { starters: ["a", "b", "c", "d"] },
    { starters: [null] },
    { required: "Do THIS now", forbidden: "this" },
  ]) {
    const invalid = sign({ ...settings, ...overrides });
    reject(encode(invalid.envelope), invalid.fingerprint);
  }
});

function command(t) {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-studio-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "agent.json");
  const cli = fileURLToPath(
    new URL("../cli/verify-studio-agent.mjs", import.meta.url),
  );
  const run = (...args) =>
    spawnSync(process.execPath, [cli, ...args, path], { encoding: "utf8" });
  writeFileSync(path, file);
  return { run, path, answerPath: join(dir, "private-answer.txt") };
}

test("CLI requires one independent fingerprint and never echoes private agent text or file details", (t) => {
  const { run, path } = command(t);
  for (const args of [
    [],
    ["--fingerprint", "short"],
    ["--fingerprint", fingerprint, "--fingerprint", fingerprint],
  ]) {
    const bad = run(...args);
    assert.equal(bad.status, 2);
    assert.equal(bad.stdout, "");
  }
  const ok = run("--fingerprint", fingerprint);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stderr, "");
  assert.deepEqual(
    JSON.parse(ok.stdout.slice(ok.stdout.indexOf("{"))),
    summary,
  );
  for (const value of [
    settings.instructions.split("\n")[0],
    settings.description,
    settings.required,
    settings.forbidden,
    settings.starters[0],
    envelope.publicKey,
    envelope.signature,
    path,
  ])
    assert.equal(ok.stdout.includes(value), false);
  const outputs = [run("--fingerprint", swap(fingerprint))];
  writeFileSync(path, Buffer.alloc(studioPackageLimit + 1));
  outputs.push(run("--fingerprint", fingerprint));
  for (const bad of outputs) {
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, "");
    assert.match(bad.stderr, /^Agent verification failed\.[^\n]+\n$/);
    assert.ok(!bad.stderr.includes(path));
  }
});

test("signed answer checks match Studio normalization, word counts, literal substrings and disabled rules", (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected call"));
  const custom = sign({
    ...settings,
    maxWords: 4,
    required: "Next step",
    forbidden: "[x]",
  });
  const evaluate = studioAnswerChecker(
    encode(custom.envelope),
    custom.fingerprint,
  );
  assert.deepEqual(evaluate(Buffer.from("ＮＥＸＴ \n sTeP: Don’t re-do.")), {
    words: 4,
    checks: 3,
    passed: 3,
    failed: 0,
    wordLimit: 1,
    requiredPhrase: 1,
    excludedPhrase: 1,
  });
  assert.deepEqual(evaluate(Buffer.from("This is a different test [X].")), {
    words: 6,
    checks: 3,
    passed: 0,
    failed: 3,
    wordLimit: 0,
    requiredPhrase: 0,
    excludedPhrase: 0,
  });
  assert.equal(evaluate(Buffer.from("Next steps")).requiredPhrase, 1);
  const none = sign({ ...settings, maxWords: 0, required: "", forbidden: "" });
  assert.deepEqual(
    studioAnswerChecker(
      encode(none.envelope),
      none.fingerprint,
    )(Buffer.from("This is fine.")),
    { words: 3, checks: 0, passed: 0, failed: 0 },
  );
  assert.throws(() =>
    studioAnswerChecker(encode(custom.envelope), fingerprint),
  );
  assert.throws(() =>
    studioAnswerChecker(
      encode({ ...custom.envelope, agent: { ...settings, maxWords: 0 } }),
      custom.fingerprint,
    ),
  );
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("a verified rule set accepts bounded UTF-8 text only", () => {
  const evaluate = studioAnswerChecker(file, fingerprint);
  for (const bad of [
    "not bytes",
    Buffer.from([0xff]),
    Buffer.from(" "),
    Buffer.from(""),
    Buffer.from("a".repeat(65537)),
    Buffer.alloc(studioAnswerByteLimit + 1),
  ])
    assert.throws(() => evaluate(bad));
  assert.equal(evaluate(Buffer.from("中".repeat(65536))).words, 1);
  assert.equal(evaluate(Buffer.from("a".repeat(65536))).words, 1);
});

test("CLI tests a private answer only against a trusted package and emits numeric scores only", (t) => {
  const { run, answerPath } = command(t);
  const check = (anchor = fingerprint, ...extra) =>
    run("--fingerprint", anchor, "--test-answer", answerPath, ...extra);
  writeFileSync(answerPath, "Recap. A private note.");
  const ok = check();
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stderr, "");
  assert.deepEqual(JSON.parse(ok.stdout), {
    words: 4,
    checks: 3,
    passed: 3,
    failed: 0,
    wordLimit: 1,
    requiredPhrase: 1,
    excludedPhrase: 1,
  });
  writeFileSync(answerPath, "Game\tchanger.\n");
  const failed = check();
  assert.equal(failed.status, 3);
  assert.equal(failed.stderr, "");
  assert.deepEqual(JSON.parse(failed.stdout), {
    words: 2,
    checks: 3,
    passed: 1,
    failed: 2,
    wordLimit: 1,
    requiredPhrase: 0,
    excludedPhrase: 0,
  });
  const duplicate = check(fingerprint, "--test-answer", answerPath);
  assert.equal(duplicate.status, 2);
  assert.equal(duplicate.stdout, "");
  const invalid = [check(swap(fingerprint))];
  for (const value of [
    Buffer.from([0xff]),
    Buffer.alloc(studioAnswerByteLimit + 1),
    " \n",
  ]) {
    writeFileSync(answerPath, value);
    invalid.push(check());
  }
  for (const bad of invalid) {
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, "");
    assert.equal(
      bad.stderr,
      "Answer check failed. Check the signed file, trusted fingerprint and UTF-8 answer file.\n",
    );
  }
});
