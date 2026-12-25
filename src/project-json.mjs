export const maxHistoryBytes = 32 * 1024 * 1024;
export const maxCheckpointBytes = 4096;

// Match JSON.stringify's key order and scalar encodings without allocating
// two more export-sized strings. JSON.parse already checked the grammar and
// the structural scan below bounds recursion, including unsigned metadata.
function checkEncoding(text, data) {
  let cursor = 0;
  function skipWhitespace() {
    // JSON.parse has ruled out every non-JSON control character.
    while (cursor < text.length && text.charCodeAt(cursor) <= 32) cursor++;
  }
  function match(expected) {
    if (!text.startsWith(expected, cursor)) throw Error();
    cursor += expected.length;
  }
  function token(expected) {
    skipWhitespace();
    match(expected);
  }
  function stringToken(value) {
    // One metadata key or value can span nearly the whole export. Let the
    // native encoder handle escapes, but bound its temporary strings.
    const chunk = 16 * 1024;
    if (value.length <= chunk) return token(JSON.stringify(value));
    token('"');
    // JSON.parse already checked the grammar. A matching literal with no
    // quotes or escapes can be compared directly in the original text.
    if (
      !value.includes('"') &&
      !value.includes("\\") &&
      text.startsWith(value, cursor)
    ) {
      cursor += value.length;
      return match('"');
    }
    let start = 0;
    while (start < value.length) {
      let end = Math.min(start + chunk, value.length);
      // Splitting a surrogate pair would encode each half as a lone escape.
      const last = value.charCodeAt(end - 1);
      if (end < value.length && last >= 0xd800 && last <= 0xdbff) end--;
      const quoted = JSON.stringify(value.slice(start, end));
      // Whitespace inside quotes is significant, even at a chunk boundary.
      match(quoted.slice(1, -1));
      start = end;
    }
    match('"');
  }
  function visit(value) {
    if (typeof value === "string") {
      stringToken(value);
    } else if (value === null || typeof value !== "object") {
      token(JSON.stringify(value));
    } else if (Array.isArray(value)) {
      token("[");
      for (let i = 0; i < value.length; i++) {
        if (i) token(",");
        visit(value[i]);
      }
      token("]");
    } else {
      token("{");
      let first = true;
      for (const key of Object.keys(value)) {
        if (!first) token(",");
        first = false;
        stringToken(key);
        token(":");
        visit(value[key]);
      }
      token("}");
    }
  }
  visit(data);
  skipWhitespace();
  if (cursor !== text.length) throw Error();
}

// Read the real view type and size, including Buffer slices and Uint8Arrays
// from other realms. An instance can override its own length properties.
const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
const viewKind = Object.getOwnPropertyDescriptor(
  typedArray,
  Symbol.toStringTag,
).get;
const viewBytes = Object.getOwnPropertyDescriptor(typedArray, "byteLength").get;

export function parseProjectJson(bytes, limit = maxHistoryBytes) {
  if (viewKind.call(bytes) !== "Uint8Array") throw Error();
  const size = viewBytes.call(bytes);
  if (
    !Number.isSafeInteger(limit) ||
    limit > maxHistoryBytes ||
    !size ||
    size > limit
  )
    throw Error();
  const text = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(bytes);
  // A 32 MiB file could otherwise expand to millions of tiny arrays. The
  // export has at most 4096 shallow signed rows. Bound structural elements
  // and whitespace splits before allocating the parsed object graph.
  let budget = 1_000_000;
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') quoted = !quoted;
    else if (quoted) {
      if (c === "\\") i++;
    } else if (c === "{" || c === "[") {
      if (++depth > 32) throw Error();
      budget--;
    } else if (c === "}" || c === "]") depth--;
    else if (c === ",") budget--;
    else if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      if (start < i) budget--;
      start = i + 1;
    }
    if (budget < 0) throw Error();
  }
  // Compare with the browser's JSON encoding, allowing pretty printing.
  // This rejects duplicate fields and numbers that lose precision in JS.
  const data = JSON.parse(text);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw Error();
  checkEncoding(text, data);
  return data;
}
