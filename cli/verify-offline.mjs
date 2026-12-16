#!/usr/bin/env node
// No dependency install, website lookup, HTML parsing or model execution.
// Only a trusted kit revision supplies the pins. Never load a checksum or
// executable from the directory containing the downloaded app.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile } from "node:fs/promises";
import { parseArgs } from "node:util";

function options(pins) {
  const { values, positionals, tokens } = parseArgs({
    options: {
      general: { type: "string", multiple: true },
      coder: { type: "string", multiple: true },
      model: { type: "string", multiple: true },
    },
    allowPositionals: true,
    tokens: true,
  });
  if (values.model) {
    const [id] = values.model;
    // The GGUF path immediately follows the model ID. Allow the HTML
    // either before the option or after the model file.
    const index = tokens.findIndex((token) => token.kind === "option");
    if (
      values.model.length !== 1 ||
      values.general ||
      values.coder ||
      id === "app" ||
      !Object.hasOwn(pins, id) ||
      !/^[a-z][a-z0-9-]{0,63}$/.test(id) ||
      positionals.length !== 2 ||
      !positionals.every(Boolean) ||
      (index !== 0 && index !== 1)
    )
      throw Error();
    return [
      ["app", positionals[1 - index]],
      [id, positionals[index]],
    ];
  }
  const model = values.general ? "general" : values.coder ? "coder" : null;
  if (
    positionals.length !== 1 ||
    !positionals[0] ||
    (values.general && values.coder) ||
    (model && (values[model].length !== 1 || !values[model][0]))
  )
    throw Error();
  const files = [["app", positionals[0]]];
  if (model) files.push([model, values[model][0]]);
  return files;
}

function unchanged(a, b) {
  return (
    a.isFile() &&
    b.isFile() &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

async function verify(file, pin) {
  const before = await lstat(file, { bigint: true });
  if (
    !before.isFile() ||
    !Number.isSafeInteger(pin.bytes) ||
    pin.bytes <= 0 ||
    before.size !== BigInt(pin.bytes) ||
    typeof pin.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(pin.sha256)
  )
    throw Error();
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (!unchanged(before, await handle.stat({ bigint: true }))) throw Error();
    const hash = createHash("sha256");
    const block = Buffer.alloc(256 * 1024);
    let remaining = pin.bytes;
    while (remaining > 0) {
      const { bytesRead } = await handle.read(
        block,
        0,
        Math.min(remaining, block.length),
        null,
      );
      if (!bytesRead) throw Error();
      hash.update(block.subarray(0, bytesRead));
      remaining -= bytesRead;
    }
    if (
      hash.digest("hex") !== pin.sha256 ||
      !unchanged(before, await handle.stat({ bigint: true }))
    )
      throw Error();
    return before;
  } finally {
    await handle.close();
  }
}

async function main() {
  const pins = JSON.parse(
    await readFile(
      new URL("../src/offline-pins.json", import.meta.url),
      "utf8",
    ),
  );
  let files;
  try {
    files = options(pins);
  } catch {
    console.error(
      "Usage: node cli/verify-offline.mjs [--model ID MODEL.gguf | --general MODEL.gguf | --coder MODEL.gguf] APP.html",
    );
    process.exitCode = 2;
    return;
  }
  const checked = [];
  for (const [name, path] of files)
    checked.push([path, await verify(path, pins[name])]);
  // Recheck the app path after hashing the much larger optional model.
  for (const [path, before] of checked)
    if (!unchanged(before, await lstat(path, { bigint: true }))) throw Error();
  console.log("Qavvi Offline matches the trusted kit build.");
  for (const [name] of files)
    console.log(name + " SHA-256 " + pins[name].sha256);
  if (files.length === 1) console.log("Model file was not checked.");
}

try {
  await main();
} catch {
  console.error(
    "Verification failed. Do not open these files. Check the kit revision, app download and selected model.",
  );
  process.exitCode = 1;
}
