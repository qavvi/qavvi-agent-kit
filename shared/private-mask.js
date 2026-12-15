import { detectEntities } from "./entities.js";
import { maskPrompt } from "./prompt-guard.js";

const labelPattern = /\[[A-Z_]+_\d+\]/g;
const secret = (kind) =>
  ["CREDENTIAL", "PRIVATE_KEY", "ACCOUNT", "CARD", "IDENTIFIER"].includes(kind);
const priority = (kind) =>
  secret(kind)
    ? kind === "CREDENTIAL" || kind === "PRIVATE_KEY"
      ? 6
      : 5
    : kind === "CUSTOM"
      ? 4
      : ["EMAIL", "PHONE", "WALLET"].includes(kind)
        ? 3
        : kind === "COMPANY"
          ? 2
          : 1;

// Conservative English-language hints, not an identity classifier. A match
// can be kept if needed for the task. Unmatched phrases can be added by hand.
const word = String.raw`\p{Lu}[\p{L}\p{M}\d’'&-]{0,48}`;
const proper = String.raw`${word}(?:[ \t]+${word}){0,2}`;
const rules = [
  [
    "COMPANY",
    new RegExp(
      String.raw`(?<![\p{L}\d])(${proper}[ \t]+(?:Labs|LLC|LLP|Inc|Corp|Corporation|Group|Industries|Limited|Ltd|GmbH|Technologies|Ventures|Holdings|Partners|Systems|Studios))\b`,
      "gu",
    ),
  ],
  [
    "COMPANY",
    new RegExp(
      String.raw`\b(?:[Cc]ompany|[Oo]rganization|[Ee]mployer|[Aa]cquir(?:e|ing|ed)|[Bb]uying|[Mm]erging with|[Ww]orks? (?:at|for))(?: is)?[:,]?[ \t]+(${proper})(?![\p{L}\d])`,
      "gu",
    ),
  ],
  [
    "NAME",
    new RegExp(
      String.raw`\b(?:[Nn]ame(?: is)?|[Rr]ecipient|[Cc]lient|[Oo]wner|[Cc]ustomer|[Ss]ender|[Ii] am|I['’]m|[Cc]ontact|[Ff]rom|[Dd]ear|[Hh]i|[Hh]ello|[Cc]all|[Ee]mail|[Aa]sk|[Mm]eet|[Ff]or|[Tt]o|[Ww]ith|[Mm]r\.?|[Mm]s\.?|[Dd]r\.?)[:,]?[ \t]+(${proper})(?![\p{L}\d])`,
      "gu",
    ),
  ],
  [
    "NAME",
    new RegExp(
      String.raw`(?<![\p{L}\d])(${proper})[ \t]+(?:owns|will|works|wrote|sent|said|agreed|signed|joined|paid|owes|requested)\b`,
      "gu",
    ),
  ],
  [
    "AMOUNT",
    /(?<![\w.])((?:(?:USD|EUR|GBP|CAD|AUD|INR|JPY)[ \t]+|(?:US|CA|AU)?[$€£¥₹][ \t]*)\d+(?:,\d{3})*(?:\.\d+)?(?:[ \t]*(?:million|billion|trillion|thousand|bn|[kmb]))?|\d+(?:,\d{3})*(?:\.\d+)?(?:[ \t]+(?:million|billion|trillion|thousand))?[ \t]+(?:USD|EUR|GBP|CAD|AUD|INR|JPY|dollars|euros|pounds))\b/gi,
  ],
];
const common =
  /^(?:A|An|The|It|We|I|You|They|He|She|This|That|AI|API|PDF|URL|CSV|JSON|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|January|February|March|April|May|June|July|August|September|October|November|December)$/;

// Resolve the existing guard's labels back to source spans. This lets a
// custom phrase cover an email or a phone without ever bypassing the guard.
function guard(content) {
  const originals = new Map();
  const { text } = maskPrompt(content, new Set(), (kind, raw, label) => {
    // A credential may contain an earlier mask, e.g. a quoted bearer token.
    const value = raw.replace(
      labelPattern,
      (s) => originals.get(s)?.value ?? s,
    );
    originals.set(label, { kind, value });
  });
  const spans = [];
  let delta = 0;
  for (const { 0: label, index } of text.matchAll(labelPattern)) {
    const match = originals.get(label);
    if (!match) continue;
    const start = index + delta;
    const end = start + match.value.length;
    if (content.slice(start, end) !== match.value)
      throw Error(
        "Cannot safely mask overlapping details. Please redact them manually.",
      );
    spans.push({ ...match, start, end });
    delta += match.value.length - label.length;
  }
  return spans;
}

const isWord = (c) => !!c && /[\p{L}\p{M}\d_]/u.test(c);

function locate(content, mandatory, candidates) {
  const spans = [...mandatory];
  for (const [value, kind] of candidates) {
    // Match literal strings only. Preserve the exact original case on reveal.
    let start = content.indexOf(value);
    while (start >= 0) {
      const end = start + value.length;
      if (
        kind === "CUSTOM" ||
        secret(kind) ||
        (!(isWord(content[start - 1]) && isWord(value[0])) &&
          !(isWord(content[end]) && isWord(value.at(-1))))
      )
        spans.push({ start, end, kind });
      start = content.indexOf(value, start + 1);
    }
  }
  // Combine overlapping intervals. Any overlap with a credential makes the
  // entire result non-restorable, even if the user marked a larger phrase.
  const regions = [];
  for (const span of spans.sort((a, b) => a.start - b.start || b.end - a.end)) {
    const prev = regions.at(-1);
    if (prev && span.start < prev.end) {
      prev.end = Math.max(prev.end, span.end);
      if (priority(span.kind) > priority(prev.kind)) prev.kind = span.kind;
    } else regions.push({ ...span });
  }
  return regions;
}

/**
 * Scope one map to one reviewed exchange, including its visible history.
 * Only messages may be forwarded. Entries and restore stay on this device.
 * @param {{role:string,content:string}[]} messages
 * @param {string[]} [extra]
 * @param {string[]} [keep]
 */
export function privatize(messages, extra = [], keep = []) {
  const reserved = new Set();
  const candidates = new Map();
  const allowed = new Set(keep);
  function add(kind, value) {
    if (
      !candidates.has(value) ||
      priority(kind) > priority(candidates.get(value))
    )
      candidates.set(value, kind);
  }
  const mandatory = messages.map(({ content }) => {
    if (typeof content !== "string") throw TypeError("Expected message text.");
    for (const label of content.match(labelPattern) ?? []) reserved.add(label);
    const spans = guard(content);
    for (const { kind, value } of spans) add(kind, value);
    detectEntities(content, (kind, value) => {
      if (secret(kind) || (!allowed.has(value) && !common.test(value)))
        add(kind, value);
    });
    for (const [kind, regex] of rules)
      for (const [, value] of content.matchAll(regex))
        if (!allowed.has(value) && !common.test(value)) add(kind, value);
    return spans;
  });
  for (const value of extra) {
    if (typeof value !== "string") throw TypeError("Expected a phrase.");
    if (value.trim()) add("CUSTOM", value);
  }

  const indices = new Map();
  const labels = new Map();
  const entries = [];
  const restoreValues = new Map();
  let count = 0;
  function mask(kind, value) {
    count++;
    const key = kind + ":" + value;
    if (labels.has(key)) return labels.get(key);
    let i = indices.get(kind) ?? 0;
    let label;
    do label = "[" + kind + "_" + ++i + "]";
    while (reserved.has(label));
    indices.set(kind, i);
    labels.set(key, label);
    if (!secret(kind)) restoreValues.set(label, value);
    entries.push({
      kind,
      label,
      value: secret(kind) ? "" : value,
      required: priority(kind) >= 3,
    });
    return label;
  }
  const masked = messages.map(({ role, content }, i) => {
    let output = "";
    let pos = 0;
    for (const { start, end, kind } of locate(
      content,
      mandatory[i],
      candidates,
    )) {
      output +=
        content.slice(pos, start) + mask(kind, content.slice(start, end));
      pos = end;
    }
    return { role, content: output + content.slice(pos) };
  });
  return {
    messages: masked,
    count,
    entries,
    // Single pass. Bound growth if a reply repeats labels for long phrases.
    restore(text) {
      let available = 65536 - text.length;
      return text.replace(labelPattern, (label) => {
        const value = restoreValues.get(label);
        if (value == null || value.length - label.length > available)
          return label;
        available -= value.length - label.length;
        return value;
      });
    },
  };
}
