// Best-effort local masking. Formats vary and unlabelled secrets can pass
// through. The caller should still show the exact outgoing text for review.
// An optional local observer lets private previews reuse these exact rules.
// Raw values never enter the default result or the outgoing request.
export function maskPrompt(text, reserved = new Set(), onMatch) {
  if (typeof text !== "string") throw new TypeError("Expected prompt text.");
  for (const label of text.match(/\[[A-Z_]+_\d+\]/g) ?? []) reserved.add(label);
  const values = new Map();
  const indices = new Map();
  let count = 0;

  function mask(kind, value) {
    if (reserved.has(value)) return value;
    count++;
    const key = kind + ":" + value;
    if (!values.has(key)) {
      let index = indices.get(kind) || 0;
      let label;
      do label = "[" + kind + "_" + ++index + "]";
      while (reserved.has(label));
      onMatch?.(kind, value, label);
      values.set(key, label);
      indices.set(kind, index);
      reserved.add(label);
    }
    return values.get(key);
  }

  // Handle whole PEM blocks before matching individual fields in the payload.
  text = text.replace(
    /-----BEGIN (?:[A-Z0-9 ]{1,32} )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]{1,32} )?PRIVATE KEY-----|$)/g,
    (value) => mask("PRIVATE_KEY", value),
  );
  text = text.replace(
    /(\b(?:Bearer|Authorization:[ \t]*Basic)[ \t]+)([\w.+/~=-]{8,})/gi,
    (_, prefix, value) => prefix + mask("CREDENTIAL", value),
  );
  // A mnemonic may contain spaces even in an unquoted environment variable.
  text = text.replace(
    /(\b(?:seed[_ -]?phrase|mnemonic)\b["']?[ \t]*[:=][ \t]*["']?)([a-z]+(?:[ \t]+[a-z]+){11,23})\b/gi,
    (_, prefix, value) => prefix + mask("CREDENTIAL", value),
  );
  // Preserve field names and delimiters in environment files, JSON and URLs.
  text = text.replace(
    /(\b(?:[\w-]{1,64}[_-])?(?:api[_-]?key|access[_-]?key|private[_-]?key|(?:client[_-]?)?secret|password|passwd|(?:access|refresh|auth)?token|passphrase|seed[_-]?phrase|mnemonic)\b["']?\s*[:=](?!=|>)\s*)(?:"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|([^\s,;&"'\[\]{}()]+))/gi,
    (all, prefix, double, single, bare, offset) => {
      const value = double ?? single ?? bare;
      if (
        !value ||
        /^(?:Bearer|Basic)\s+\[CREDENTIAL_\d+\]$/i.test(value) ||
        (bare &&
          (/^(?:process\.env\.|import\.meta\.|null$|undefined$|true$|false$)/i.test(
            value,
          ) ||
            text[offset + all.length] === "("))
      )
        return all;
      const quote = bare ? "" : double != null ? '"' : "'";
      return prefix + quote + mask("CREDENTIAL", value) + quote;
    },
  );
  text = text.replace(
    /\b(?:(?:sk-|[sr]k_(?:live|test)_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|npm_|AIza|AKIA|ASIA)[A-Za-z0-9_-]{12,}|eyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]{6,}|0x[0-9a-fA-F]{64}\b)/g,
    (value) => mask("CREDENTIAL", value),
  );
  // Gateway credentials may appear immediately after a filename, delimiter
  // or other pasted data. Never depend on a leading word boundary here.
  text = text.replace(/vck_[A-Za-z0-9_-]+/g, (value) =>
    mask("CREDENTIAL", value),
  );
  text = text.replace(
    /[\w.+%-]{1,64}@[\w.-]{1,253}\.[a-z]{2,63}\b/gi,
    (value) => mask("EMAIL", value),
  );
  text = text.replace(
    /\b(?:0x[a-f\d]{40}|bc1[ac-hj-np-z02-9]{25,87})\b/gi,
    (value) => mask("WALLET", value),
  );
  // Solana addresses use base58. Skip ordinary long words and hex commit IDs.
  text = text.replace(/\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g, (value) =>
    (/\d/.test(value) && /[G-Zg-z]/.test(value)) || /^1{32}$/.test(value)
      ? mask("WALLET", value)
      : value,
  );
  text = text.replace(
    /(?<![\w.])(?:\+\d{1,3}[ .-]?(?:\(\d{1,4}\)[ .-]?)?(?:\d[ .-]?){6,12}\d|(?:\(\d{3}\)[ .-]?|\d{3}[ .-]?)\d{3}[ .-]?\d{4})(?!\w)/g,
    (value) => mask("PHONE", value),
  );
  return { text, count, kinds: [...indices.keys()] };
}
