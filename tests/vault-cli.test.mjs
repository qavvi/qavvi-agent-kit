import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  inspectVaultSettlement,
  verifyVaultSettlement,
  inspectVaultAccounts,
  inspectVaultDeployment,
  estimateVaultRent,
} from "qavvi-agent-kit/solana/mainnet";
import { release } from "../cli/vault-run.mjs";
import { pilotProgram } from "../src/capsules/vault-instructions.js";

test("operator commands cannot sign via CLI arguments or piped approvals", () => {
  const home = mkdtempSync(join(tmpdir(), "qavvi-vault-cli-"));
  try {
    for (const args of [
      ["init"],
      ["recover-payer"],
      ["run", "send", "immutable", "1", "5000"],
      ["run", "swap", "immutable", "1", "5000"],
      ["run", "swap", "immutable", "1", "5000", "10", "--yes"],
      ["run", "fund", "immutable", "1", "5000"],
      ["artifact", "package.json"],
    ]) {
      const child = spawnSync(
        process.execPath,
        [
          "--import=data:text/javascript,globalThis.fetch%3D()%3D%3E%7Bthrow%20Error('Offline.')%7D",
          "cli/vault.mjs",
          ...args,
        ],
        {
          input: "EXPORT PAYER\nnever-log-sentinel\n",
          env: { ...process.env, HOME: home },
          encoding: "utf8",
        },
      );
      assert.ok(child.status === 1 || child.status === 2);
      assert.doesNotMatch(child.stderr + child.stdout, /never-log-sentinel/);
      assert.equal(child.stdout, "");
    }
    assert.deepEqual(readdirSync(home), []);
  } finally {
    rmSync(home, { recursive: true });
  }
});
test("the mainnet API exposes inspection without any operator operations", async () => {
  for (const fn of [
    inspectVaultSettlement,
    verifyVaultSettlement,
    inspectVaultAccounts,
    inspectVaultDeployment,
    estimateVaultRent,
  ])
    assert.equal(typeof fn, "function");
  const sdk = await import("qavvi-agent-kit/solana/mainnet");
  for (const fn of [
    "submitPilotStep",
    "sendTransaction",
    "openIdentity",
    "actionPlan",
    "buildFundingMessage",
    "buildVaultMessage",
    "exportPayerFile",
  ])
    assert.equal(fn in sdk, false);
  assert.equal(release.programId, pilotProgram);
  assert.equal(release.codeBytes, 303952);
  assert.equal(
    release.codeSha256,
    "272b27f546ac07d946fe4df3ce8f2bd56c96031d1ea94e9a941f61bc55aad09a",
  );
});
