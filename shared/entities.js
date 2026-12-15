// Bundled, rule-based English entity recognition. No remote model, lookup,
// logging or cross-request learning. Only return verbatim source fragments.
import nlp from "compromise";

const street = String.raw`(?:alley|avenue|ave|boulevard|blvd|circle|cir|court|ct|drive|dr|highway|hwy|lane|ln|parkway|pkwy|place|pl|road|rd|square|sq|street|st|terrace|ter|trail|trl|way|crescent|close|mews|row)`;
const unit = String.raw`(?:[.,]?[ \t]+(?:(?:apt|apartment|unit|suite|ste|floor|flat)\.?[ \t]*|#)[\w-]{1,12})?`;
const city = String.raw`(?:,?[ \t]+[\p{L}.'’-]+(?:[ \t]+[\p{L}.'’-]+){0,4},?[ \t]+[A-Z]{2}[ \t]+\d{5}(?:-\d{4})?)?`;
const address = new RegExp(
  String.raw`(?<![\p{L}\d])((?:\d{1,6}[a-z]?(?:-\d{1,6})?[ \t]+(?:[\p{L}\d.'’\-]{1,40}[ \t]+){1,6}${street}\b${unit}|P\.?[ \t]*O\.?[ \t]+Box[ \t]+\d+)${city})`,
  "giu",
);
const patterns = [
  ["ADDRESS", address],
  [
    "DOB",
    /\b(?:DOB|date of birth|born on|birthday)(?: is)?[ \t]*[:=]?[ \t]*((?:\d{1,4}[-/.]){2}\d{1,4}|(?:\d{1,2}[ \t]+)?[a-z]{3,9}[ \t]+(?:\d{1,2},?[ \t]+)?\d{4})\b/gi,
  ],
  ["IDENTIFIER", /\b(\d{3}-\d{2}-\d{4})\b/g],
  [
    "IDENTIFIER",
    /\b(?:ssn|social security|passport|tax id|national id|driver'?s? licen[cs]e|employee id|patient id|medical record|MRN)(?:[ \t]*(?:number|no\.?|id))?(?:[ \t]+is)?[ \t]*[:#=]?[ \t]*([a-z0-9-]{0,12}\d[a-z0-9-]{3,22}|\d{3} \d{2} \d{4})\b/gi,
  ],
  [
    "ACCOUNT",
    /\b(?:bank account|account|acct|routing|sort code|iban|a\/c)(?:[ \t]*(?:number|no\.?|id))?(?:[ \t]+is)?[ \t]*[:#=]?[ \t]*([a-z]{0,4}\d(?:[ -]?\d){3,33})\b/gi,
  ],
  [
    "ACCOUNT",
    /\b([A-Z]{2}\d{2} ?[A-Z0-9]{4}(?: ?[A-Z0-9]{4}){1,6}(?: ?[A-Z0-9]{1,3})?)\b/g,
  ],
  [
    "ACCOUNT",
    /\biban(?: is)?[ \t]*[:#=]?[ \t]*([a-z]{2}\d{2} ?[a-z0-9]{4}(?: ?[a-z0-9]{4}){1,6}(?: ?[a-z0-9]{1,3})?)\b/gi,
  ],
  [
    "CARD",
    /(?<![\w-])(\d{4}(?:[ -]?\d{4}){3}(?:[ -]?\d{1,3})?|\d{4}[ -]?\d{6}[ -]?\d{5})(?![\w-])/g,
  ],
];

export function detectEntities(content, add) {
  for (const [kind, pattern] of patterns)
    for (const [, text] of content.matchAll(pattern)) add(kind, text);

  // Skip numeric reports and avoid passing aliases to the English tagger.
  if (!/\p{L}/u.test(content)) return;
  const doc = nlp(content.replace(/\[[A-Z_]+_\d+\]/g, " "));
  for (const [kind, entities] of [
    ["NAME", doc.people()],
    ["COMPANY", doc.organizations()],
  ]) {
    for (const phrase of entities.out("array")) {
      const text = phrase
        .replace(/^[^\p{L}\d]+|[^\p{L}\d]+$/gu, "")
        .replace(/['’]s$/i, "");
      if (text.length > 1 && text.length <= 140 && content.includes(text))
        add(kind, text);
    }
  }
}
