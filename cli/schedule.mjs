#!/usr/bin/env node
import { parseArgs } from "node:util";
import {
  cancelSchedule,
  prepareSchedule,
  scheduleStatus,
  tickSchedule,
  waitUntil,
} from "../src/schedule.mjs";

const help = `node cli/schedule.mjs prepare --dir NEW_DIR --agent FILE --fingerprint HEX --input TEXT_FILE [--input TEXT_FILE ...] [--start YYYY-MM-DDTHH:mm:ssZ] [--every MINUTES]
node cli/schedule.mjs run|tick --dir DIR --approve PLAN_SHA256
node cli/schedule.mjs status|cancel --dir DIR
See docs/schedule.md. Only run and tick can send requests.`;

function options([command, ...args]) {
  const allowed = {
    prepare: ["agent", "fingerprint", "input", "start", "every"],
    status: [],
    cancel: [],
    run: ["approve"],
    tick: ["approve"],
  };
  if (!Object.hasOwn(allowed, command)) throw Error();
  const { values } = parseArgs({
    args,
    options: Object.fromEntries(
      ["dir", ...allowed[command]].map((name) => [
        name,
        { type: "string", multiple: true },
      ]),
    ),
  });
  const result = { command };
  for (const [name, list] of Object.entries(values)) {
    if (list.some((v) => !v) || (name !== "input" && list.length !== 1))
      throw Error();
    result[name] = list[0];
  }
  if (!result.dir) throw Error();
  if (command === "prepare") {
    if (
      !result.agent ||
      !result.fingerprint ||
      !result.input ||
      (result.every && !/^[1-9]\d{1,3}$/.test(result.every))
    )
      throw Error();
    if (result.start) {
      const date = new Date(result.start);
      if (date.toISOString().replace(".000Z", "Z") !== result.start)
        throw Error();
      result.start = date.getTime();
    }
    result.minutes = result.every ? Number(result.every) : 60;
    result.inputs = values.input;
    result.agentFile = result.agent;
  } else if (
    ["run", "tick"].includes(command) &&
    !/^[a-f0-9]{64}$/.test(result.approve)
  ) {
    throw Error();
  }
  return result;
}

const print = (value) => console.log(JSON.stringify(value));
async function main(args) {
  const { dir, command, approve } = args;
  if (command === "prepare") {
    print(await prepareSchedule(args));
    console.error(
      "Review plan.json and agent.json privately before approving. No requests sent.",
    );
  } else if (command === "status") {
    print(await scheduleStatus(dir));
  } else if (command === "cancel") {
    await cancelSchedule(dir);
    print({ state: "cancelled" });
  } else {
    const [major, minor, patch] = process.versions.node.split(".").map(Number);
    if (
      major < 24 ||
      (major === 24 && (minor < 22 || (minor === 22 && patch < 1)))
    ) {
      console.error("Use Node.js 24.22.1 or later for confidential inference.");
      process.exitCode = 1;
      return;
    }
    const { confidentialChat } = await import("../src/relay/confidential.mjs");
    do {
      const outcome = await tickSchedule(dir, approve, confidentialChat);
      print(outcome);
      if (["failed", "withheld", "missed", "expired"].includes(outcome.state))
        process.exitCode = 1;
      if (command === "tick" || !outcome.nextAt) break;
      await waitUntil(dir, outcome.nextAt);
    } while (true);
  }
}

if (process.argv.length === 3 && process.argv[2] === "--help") {
  console.log(help);
} else {
  let args;
  try {
    args = options(process.argv.slice(2));
  } catch {
    console.error(help);
    process.exitCode = 2;
  }
  if (args) {
    try {
      await main(args);
    } catch {
      console.error(
        "Schedule stopped. Check the files, permissions, limits and original plan digest.",
      );
      process.exitCode = 1;
    }
  }
}
