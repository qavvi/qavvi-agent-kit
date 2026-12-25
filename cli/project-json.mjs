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
  function token(expected) {
    skipWhitespace();
    if (!text.startsWith(expected, cursor)) throw Error();
    cursor += expected.length;
  }
  function visit(value) {
    if (value === null || typeof value !== "object") {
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
        token(JSON.stringify(key));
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

export function parseProjectJson(bytes, limit = maxHistoryBytes) {
  if (
    !Number.isSafeInteger(limit) ||
    limit > maxHistoryBytes ||
    !(bytes instanceof Uint8Array) ||
    !bytes.length ||
    bytes.length > limit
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
