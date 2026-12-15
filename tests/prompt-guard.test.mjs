import { test } from "node:test";
import assert from "node:assert/strict";
import { maskPrompt } from "../shared/prompt-guard.js";

test("replaces repeated values consistently, avoiding placeholder collisions", () => {
  const result = maskPrompt(
    "Keep [EMAIL_1]. Send to a+b@example.org or b@test.dev. Copy a+b@example.org.",
  );
  assert.deepEqual(result, {
    text: "Keep [EMAIL_1]. Send to [EMAIL_2] or [EMAIL_3]. Copy [EMAIL_2].",
    count: 3,
    kinds: ["EMAIL"],
  });
  assert.deepEqual(maskPrompt(result.text), {
    text: result.text,
    count: 0,
    kinds: [],
  });
});

test("masks common credentials and preserves configuration structure", () => {
  const fake = "sk-proj-" + "x".repeat(30);
  const examples = [
    ["OPENAI_API_KEY=" + fake, "OPENAI_API_KEY=[CREDENTIAL_1]"],
    [
      '{"accessToken":"abc123", "client_secret":"example value"}',
      '{"accessToken":"[CREDENTIAL_1]", "client_secret":"[CREDENTIAL_2]"}',
    ],
    ["password = 'example private words'", "password = '[CREDENTIAL_1]'"],
    [
      "seed phrase: " + "word ".repeat(11) + "example",
      "seed phrase: [CREDENTIAL_1]",
    ],
    ["Authorization: Bearer " + fake, "Authorization: Bearer [CREDENTIAL_1]"],
    [
      "https://example.org/?token=123&ok=yes",
      "https://example.org/?token=[CREDENTIAL_1]&ok=yes",
    ],
    [fake + " and ghp_" + "X".repeat(30), "[CREDENTIAL_1] and [CREDENTIAL_2]"],
  ];
  for (const [source, expected] of examples) {
    const result = maskPrompt(source);
    assert.equal(result.text, expected);
    assert.equal(maskPrompt(expected).count, 0);
  }
});

test("masks a whole private key including truncated blocks", () => {
  for (const type of ["", "OPENSSH ", "RSA ", "EC ", "ENCRYPTED "]) {
    const start = "-----BEGIN " + type + "PRIVATE KEY-----\nexample\n";
    const end = "-----END " + type + "PRIVATE KEY-----";
    assert.equal(
      maskPrompt(start + end + "\nDone").text,
      "[PRIVATE_KEY_1]\nDone",
    );
    assert.equal(maskPrompt(start).text, "[PRIVATE_KEY_1]");
  }
});

test("masks blockchain addresses and common phone formats", () => {
  const eth = "0x" + "a".repeat(40);
  const sol = "5QZt".repeat(11);
  const result = maskPrompt(
    eth + " " + sol + " +1 (415) 555-0123, (212) 555-0101 or +44 20 7946 0123",
  );
  assert.equal(
    result.text,
    "[WALLET_1] [WALLET_2] [PHONE_1], [PHONE_2] or [PHONE_3]",
  );
  assert.equal(result.count, 5);
  assert.deepEqual(maskPrompt(result.text), {
    text: result.text,
    count: 0,
    kinds: [],
  });
});

test("ordinary dates, links, commits and code stay readable", () => {
  const ordinary = [
    "2026-12-14 11:43:27 UTC. Contact @qavvi.",
    "https://github.com/qavvi/qavvi-agent-kit",
    "https://github.com/qavvi/qavvi-agent-kit/commit/" + "abcde12345".repeat(4),
    "const token = getToken(); const apiKey = process.env.API_KEY;",
    "if (token === null) return true;",
    "Test version 2.40.1 at 127.0.0.1",
    "Run the model with a basic instruction.",
  ];
  for (const text of ordinary)
    assert.deepEqual(maskPrompt(text), { text, count: 0, kinds: [] });
  assert.throws(() => maskPrompt(null), TypeError);
});
