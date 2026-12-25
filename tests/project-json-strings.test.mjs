import assert from "node:assert/strict";
import { test } from "node:test";
import { parseProjectJson } from "../cli/project-json.mjs";

// Inputs here are valid compact JSON. A native round trip is an independent
// oracle for which spellings and property orders survive without changes.
function checkMembers(members) {
  const text = `{"snapshot":[{${members}}]}`;
  const expected = JSON.parse(text);
  const read = () => parseProjectJson(Buffer.from(text));
  if (JSON.stringify(expected) === text) assert.deepEqual(read(), expected);
  else assert.throws(read);
}

function checkString(encoded) {
  checkMembers(`"${encoded}":0,"after":true`);
  checkMembers(`"before":"${encoded}","after":true`);
}

test("key and value escapes agree with JSON.stringify for every control character", () => {
  for (let i = 0; i < 32; i++) {
    const hex = i.toString(16).padStart(4, "0");
    checkString(`\\u${hex}`);
    checkString(`\\u${hex.toUpperCase()}`);
    checkString(JSON.stringify(String.fromCharCode(i)).slice(1, -1));
  }
});

test("surrogates and escaped punctuation retain only their canonical spellings", () => {
  for (const encoded of [
    "",
    " \u2028\u2029🟢 ",
    String.raw`\\u0041\"\\`,
    String.raw`\u0022`,
    String.raw`\u005c`,
    String.raw`\u2028\u2029`,
    String.raw`\ud800`,
    String.raw`\udfff`,
    String.raw`\uD800`,
    String.raw`\ud83d\udfe2`,
    String.raw`\udfff\ud800`,
    String.raw`\ud800🟢\udfff`,
  ])
    checkString(encoded);
});

test("long keys and values check the beginning, interior and end of each token", () => {
  const pad = "x".repeat(65535);
  for (const part of [
    "  ",
    String.raw`\n  `,
    String.raw`\"\\\n`,
    "🟢",
    String.raw`\ud800`,
    String.raw`\ud83d\udfe2`,
    String.raw`\u0078`,
    String.raw`\/`,
  ]) {
    checkString(part + pad);
    checkString(pad + part + pad);
    checkString(pad + part);
  }
  // Require the escaped path with a pair crossing the 16,384th code unit.
  const edge = String.raw`\n` + "x".repeat(16382);
  checkString(edge + "🟢  " + pad);
  checkString(edge + String.raw`\ud83d\udfe2` + pad);
  checkString(edge + String.raw`\ud800`);
  checkMembers(`"${pad}a":1,"${pad}b":2`);
  checkMembers(`"${pad}a":1,"${pad}a":2`);
  checkMembers(`"${pad}a":1,"${pad}\\u0061":2`);
  checkMembers(`"${pad}":1,"0":2`);
  checkMembers(`"0":2,"${pad}":1`);
});

test("a single long metadata key or value cannot force export-sized re-encoding", (t) => {
  const large = ' \\"🟢\n'.repeat(128 * 1024);
  const data = { snapshot: { [large]: large } };
  const bytes = Buffer.from(JSON.stringify(data));
  const encode = JSON.stringify;
  t.mock.method(JSON, "stringify", (value) => {
    if (typeof value === "string") assert.ok(value.length <= 64 * 1024);
    return encode(value);
  });
  assert.deepEqual(parseProjectJson(bytes), data);
});
