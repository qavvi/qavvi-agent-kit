#!/usr/bin/env node
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  studioPackageLimit,
  verifyStudioAgent,
  studioAnswerByteLimit,
  studioAnswerChecker,
} from "../src/studio-agent.mjs";

function options() {
  const { values, positionals } = parseArgs({
    options: {
      fingerprint: { type: "string", multiple: true },
      "test-answer": { type: "string", multiple: true },
    },
    allowPositionals: true,
  });
  if (
    positionals.length !== 1 ||
    values.fingerprint?.length !== 1 ||
    (values["test-answer"] &&
      (values["test-answer"].length !== 1 || !values["test-answer"][0])) ||
    !/^[0-9a-f]{64}$/i.test(values.fingerprint[0])
  )
    throw Error();
  return {
    file: positionals[0],
    fingerprint: values.fingerprint[0],
    answer: values["test-answer"]?.[0],
  };
}

async function read(file, limit) {
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const meta = await handle.stat();
    if (!meta.isFile() || !meta.size || meta.size > limit) throw Error();
    const data = Buffer.alloc(meta.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(
        data,
        offset,
        data.length - offset,
      );
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== meta.size) throw Error();
    return data.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

let args;
try {
  args = options();
} catch {
  console.error(
    "Run node cli/verify-studio-agent.mjs --fingerprint SHA256_HEX [--test-answer ANSWER.txt] FILE.json",
  );
  process.exitCode = 2;
}
if (args) {
  try {
    const file = await read(args.file, studioPackageLimit);
    if (args.answer) {
      const evaluate = studioAnswerChecker(file, args.fingerprint);
      const score = evaluate(await read(args.answer, studioAnswerByteLimit));
      console.log(JSON.stringify(score));
      if (score.failed) process.exitCode = 3;
    } else {
      const result = verifyStudioAgent(file, args.fingerprint);
      console.log(
        "Trusted fingerprint matched. ML-DSA-65 agent settings verified offline.",
      );
      console.log(JSON.stringify(result, null, 2));
    }
  } catch {
    console.error(
      args.answer
        ? "Answer check failed. Check the signed file, trusted fingerprint and UTF-8 answer file."
        : "Agent verification failed. Check the original file and the separately trusted fingerprint.",
    );
    process.exitCode = 1;
  }
}
