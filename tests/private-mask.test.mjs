import test from "node:test";
import assert from "node:assert/strict";
import { privatize } from "../shared/private-mask.js";
import { maskPrompt } from "../shared/prompt-guard.js";

const user = (content) => ({ role: "user", content });

test("a contract can be reviewed under consistent aliases and restored on this device", () => {
  const source = user(
    "My company, Vertex Labs, is acquiring Meridian for $4.8 million. Review this agreement.",
  );
  const { messages, count, entries, restore } = privatize([source]);
  assert.deepEqual(messages, [
    user(
      "My company, [COMPANY_1], is acquiring [COMPANY_2] for [AMOUNT_1]. Review this agreement.",
    ),
  ]);
  assert.equal(count, 3);
  assert.equal(entries.length, 3);
  assert(entries.every((entry) => !entry.required));
  assert.equal(restore(messages[0].content), source.content);
  assert.equal(
    restore("[COMPANY_1] owes [COMPANY_2] [AMOUNT_1]."),
    "Vertex Labs owes Meridian $4.8 million.",
  );
  assert.equal(
    restore("[COMPANY_27] [COMPANY_01] [company_1] [AMOUNT_"),
    "[COMPANY_27] [COMPANY_01] [company_1] [AMOUNT_",
  );
});

test("the same detected detail keeps its label throughout reviewed history", () => {
  const original = [
    { role: "system", content: "Write concise replies." },
    user("Maya paid £12.20. Send a copy to maya@example.com."),
    { role: "assistant", content: "Maya has paid £12.20." },
    user("For Maya at maya@example.com. Keep [EMAIL_1] and [NAME_1] literal."),
  ];
  const { messages, count, entries, restore } = privatize(original);
  assert.equal(entries.length, 3);
  assert.equal(count, 7);
  assert.equal(
    messages[1].content,
    "[NAME_2] paid [AMOUNT_1]. Send a copy to [EMAIL_2].",
  );
  assert.equal(messages[2].content, "[NAME_2] has paid [AMOUNT_1].");
  assert.equal(
    messages[3].content,
    "For [NAME_2] at [EMAIL_2]. Keep [EMAIL_1] and [NAME_1] literal.",
  );
  for (const [i, m] of messages.entries()) {
    assert.equal(m.role, original[i].role);
    assert.equal(restore(m.content), original[i].content);
  }
});

test("specific values can be kept while core guard details never get skipped", () => {
  const prompt = user(
    "My name is José Pérez. I work at Halo Labs. Email me at a+b@example.org. USD 1,200.25 or 900 EUR.",
  );
  const keep = ["José Pérez", "a+b@example.org", "USD 1,200.25"];
  const plan = privatize([prompt], [], keep);
  assert.equal(
    plan.messages[0].content,
    "My name is José Pérez. I work at [COMPANY_1]. Email me at [EMAIL_1]. USD 1,200.25 or [AMOUNT_1].",
  );
  assert.equal(plan.entries.find((e) => e.kind === "EMAIL").required, true);
  assert.equal(plan.restore(plan.messages[0].content), prompt.content);
  assert(
    !privatize([prompt], ["José Pérez"], keep).messages[0].content.includes(
      "José Pérez",
    ),
  );
});

test("manual phrases are literal, merge overlaps and cannot be bypassed by keeping their contents", () => {
  const original = user(
    "Case A.*[X] 123 and A.*[X] 123, not Axyz. Contact pat@example.net today.",
  );
  const values = ["A.*[X]", "[X] 123", "pat@example.net today", ""];
  const plan = privatize([original], values, values);
  assert.equal(
    plan.messages[0].content,
    "Case [CUSTOM_1] and [CUSTOM_1], not Axyz. Contact [CUSTOM_2].",
  );
  assert.equal(plan.count, 3);
  assert.equal(plan.entries.length, 2);
  assert(plan.entries.every((e) => e.required));
  assert.equal(plan.restore(plan.messages[0].content), original.content);
  assert.throws(() => privatize([original], [null]), /phrase/);
});

test("credentials never appear in the outbound plan, entries or restored reply", () => {
  const password = "sample2468";
  const token = "sk-proj-" + "z".repeat(24);
  const key = "-----BEGIN PRIVATE KEY-----\nEXAMPLE\n-----END PRIVATE KEY-----";
  const phrase = "orange ".repeat(11) + "apple";
  const messages = [
    user("Please check " + token + " and " + password + "."),
    user(
      "password=" +
        password +
        " token=" +
        token +
        "\nseed phrase: " +
        phrase +
        "\n" +
        key,
    ),
  ];
  const plan = privatize(
    messages,
    ["password=" + password],
    [password, key, token, phrase],
  );
  assert(plan.entries.length >= 4);
  assert(plan.entries.every((e) => e.required && !e.value));
  for (const detail of [password, key, token, phrase])
    assert(!JSON.stringify(plan).includes(detail));
  for (const m of plan.messages)
    assert.equal(plan.restore(m.content), m.content);
});

test("nested guard matches, bearer tokens and truncated PEMs stay hidden", () => {
  const token = "featureTest012345";
  const content =
    'password="a Bearer ' +
    token +
    '"\nAuthorization: Bearer ' +
    token +
    "\n-----BEGIN EC PRIVATE KEY-----\nexample";
  const plan = privatize([user(content)]);
  assert.equal(
    plan.restore(plan.messages[0].content),
    'password="[CREDENTIAL_1]"\nAuthorization: Bearer [CREDENTIAL_2]\n[PRIVATE_KEY_1]',
  );
  assert(!JSON.stringify(plan).includes(token));
});

test("keeps wallet, email and phone redactions mandatory, and accepts ordinary dates and code", () => {
  const sol = "5QZt".repeat(11);
  const privateText = [sol, "a+b@example.org", "+1 (415) 555-0123"];
  const source = privateText.join(" and ");
  const plan = privatize([user(source)], [], privateText);
  assert.equal(
    plan.messages[0].content,
    "[WALLET_1] and [EMAIL_1] and [PHONE_1]",
  );
  assert.equal(plan.restore(plan.messages[0].content), source);
  assert(plan.entries.every((e) => e.required));
  const ordinary =
    "The contract renews on May 1. Check on Friday. const token = getToken(); Version 1.2.1.";
  assert.deepEqual(privatize([user(ordinary)]).messages, [user(ordinary)]);
  assert.deepEqual(maskPrompt("a+b@example.org"), {
    text: "[EMAIL_1]",
    count: 1,
    kinds: ["EMAIL"],
  });
});

test("the model sees ordinary messages only, and no user-entered alias is restored", () => {
  const m = {
    role: "user",
    content: "Contact Maya. [NAME_1] and [EMAIL_1] are literal.",
    restore: "untrusted",
  };
  const plan = privatize([m]);
  assert.deepEqual(plan.messages, [
    user("Contact [NAME_2]. [NAME_1] and [EMAIL_1] are literal."),
  ]);
  const other = privatize([user("Different request")]);
  assert.equal(other.restore("[NAME_2]"), "[NAME_2]");
  assert.equal(plan.restore(plan.messages[0].content), m.content);
  assert.throws(() => privatize([user(null)]), /message/);
});

test("Vercel gateway keys stay out of messages and restoration, including inline pasted text", () => {
  const key = "vck_" + "aBcD0_12-".repeat(6);
  const source = [
    key,
    "a pasted prefix_" + key + "/more",
    '{"text":"' + key + '"}',
    "AI_GATEWAY_API_KEY=" + key,
    "Authorization: Bearer " + key,
    "https://example.org/?key=" + key,
  ];
  for (const content of source) {
    const guard = maskPrompt(content);
    assert(!guard.text.includes(key));
    assert.deepEqual(guard.kinds, ["CREDENTIAL"]);
    const plan = privatize([user(content)], [content], [key]);
    assert(!JSON.stringify(plan).includes(key));
    assert(!plan.restore(plan.messages[0].content).includes(key));
    assert(
      plan.entries.every(
        (e) => e.kind === "CREDENTIAL" && e.value === "" && e.required,
      ),
    );
  }
});

test("restoration never recursively expands aliases or grows a reply beyond 64K", () => {
  const large = "internal ".repeat(24).trim();
  const plan = privatize([user(large)], [large]);
  const restored = plan.restore("[CUSTOM_1] ".repeat(1200));
  assert(restored.startsWith(large));
  assert(restored.endsWith("[CUSTOM_1] "));
  assert(restored.length <= 65536);

  const literal = "code [CUSTOM_2]";
  const reserved = privatize(
    [user(literal + " and a test")],
    [literal, "test"],
  );
  assert.equal(reserved.restore("[CUSTOM_1]"), literal);
  assert.equal(reserved.restore("[CUSTOM_2]"), "[CUSTOM_2]");
});
