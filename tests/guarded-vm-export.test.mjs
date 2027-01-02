// A recorded SPL sale and a synthetic rollback exercise the exporter without
// a Rust build. The full Mollusk run supplies both token programs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const id = "2b365f30287ac89f32c81febcefcc7ea5abc4df7554bbae03132a2923a2d2083";
const read = (kind) =>
  JSON.parse(readFileSync(`examples/solana/launch-guard/${id}.${kind}.json`));
const build = "synthetic program for exporter tests";
const success = {
  synthetic: true,
  source: "mollusk",
  result: read("result"),
  snapshot: {
    ...read("snapshot"),
    programSha256: createHash("sha256").update(build).digest("hex"),
  },
};
const failure = structuredClone(success);
const vault = Buffer.from(failure.snapshot.vault.data, "base64");
vault.writeBigUInt64LE(49999999n, 64);
failure.snapshot.vault.data = vault.toString("base64");
const { meta } = failure.result;
meta.err = { InstructionError: [0, "InsufficientFunds"] };
meta.postBalances = meta.preBalances;
meta.preTokenBalances[0].uiTokenAmount.amount = "50000001";
meta.preTokenBalances[2].uiTokenAmount.amount = "49999999";
meta.postTokenBalances = meta.preTokenBalances;

function rehearsal(t) {
  const dir = mkdtempSync(join(tmpdir(), "guard-export-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const save = (name, content) =>
    writeFileSync(join(dir, name + ".json"), content);
  writeFileSync(join(dir, "qavvi_launch_guard.so"), build);
  save("spl-success", JSON.stringify(success));
  save("spl-failure", JSON.stringify(failure));
  return {
    dir,
    save,
    reject(expected, split = true) {
      const before = readdirSync(dir).sort();
      const args = ["scripts/check-guard-reports.mjs", dir];
      if (split) args.push(join(dir, "export"));
      const run = spawnSync(process.execPath, args, {
        encoding: "utf8",
        env: { SBF_OUT_DIR: dir },
      });
      assert.equal(run.status, 1);
      assert.equal(run.stdout, "");
      assert.deepEqual(readdirSync(dir).sort(), before);
      assert.doesNotMatch(run.stderr, /PRIVATE_FIXTURE/);
      assert.match(run.stderr, expected);
    },
  };
}

test("reject repeated nested fields before exporting a normalized success", (t) => {
  const { save, reject } = rehearsal(t);
  const raw = JSON.stringify(success);
  save(
    "spl-success",
    raw.replace('"slot":1000', '"slot":"PRIVATE_FIXTURE","slot":1000'),
  );
  reject(/Invalid spl success capture/);
});

test("an instruction rehearsal cannot supply a block position", (t) => {
  const { save, reject } = rehearsal(t);
  for (const [name, capture] of [["failure", failure], ["success", success]]) {
    const changed = structuredClone(capture);
    changed.result.transactionIndex = 0;
    save("spl-" + name, JSON.stringify(changed));
    reject(new RegExp("Invalid spl " + name + " capture"));
  }
});

test("reject a fractional rollback slot that rounds to 1000", (t) => {
  const { save, reject } = rehearsal(t);
  const raw = JSON.stringify(failure);
  save(
    "spl-failure",
    raw.replace('"slot":1000', '"slot":1000.00000000000000001'),
  );
  reject(/Invalid spl failure capture/, false);
});

test("a rollback cannot come from a different slot than its bank", (t) => {
  const { save, reject } = rehearsal(t);
  const changed = structuredClone(failure);
  changed.result.slot++;
  save("spl-failure", JSON.stringify(changed));
  reject(/Invalid spl failure capture/);
  changed.snapshot.slot++;
  save("spl-failure", JSON.stringify(changed));
  reject(/Inconsistent spl VM captures/);
});

test("a rollback with equal balances must still match the shortfall bank", (t) => {
  const { save, reject } = rehearsal(t);
  const changed = structuredClone(failure);
  changed.result.meta.preTokenBalances[2].uiTokenAmount.amount = "49999998";
  // The fixture intentionally shares the pre and post balance arrays.
  assert.deepEqual(
    changed.result.meta.preTokenBalances,
    changed.result.meta.postTokenBalances,
  );
  save("spl-failure", JSON.stringify(changed));
  reject(/Inconsistent spl VM captures/);
});

test("even a failed VM instruction must stay inside the signed compute budget", (t) => {
  const { save, reject } = rehearsal(t);
  const changed = structuredClone(failure);
  changed.result.meta.computeUnitsConsumed = 200001;
  save("spl-failure", JSON.stringify(changed));
  reject(/Inconsistent spl VM captures/);
});

test("preserve both destinations when the second token capture fails", (t) => {
  const { save, reject } = rehearsal(t);
  save("token2022-success", '{"PRIVATE_FIXTURE":');
  reject(/Invalid token2022 success capture/);
  reject(/Invalid token2022 success capture/, false);
});

test("inconsistent records cannot leak raw values in assertion diagnostics", (t) => {
  const { save, reject } = rehearsal(t);
  const changed = structuredClone(failure);
  changed.result.meta.err.InstructionError[1] = "PRIVATE_FIXTURE";
  save("spl-failure", JSON.stringify(changed));
  reject(/Inconsistent spl VM captures/);
});

test("read bounded regular files and never print malformed input", (t) => {
  const { save, reject, dir } = rehearsal(t);
  const original = JSON.stringify(success);
  save("spl-success", original.padEnd(256 * 1024 + 1));
  reject(/Invalid spl success capture/);
  save(
    "spl-success",
    Buffer.concat([
      Buffer.from('{"PRIVATE_FIXTURE":"'),
      Buffer.of(0xff),
      Buffer.from('"}'),
    ]),
  );
  reject(/Invalid spl success capture/);
  if (process.platform === "win32") return;
  save("linked", original);
  rmSync(join(dir, "spl-success.json"));
  symlinkSync("linked.json", join(dir, "spl-success.json"));
  reject(/Invalid spl success capture/);
});
