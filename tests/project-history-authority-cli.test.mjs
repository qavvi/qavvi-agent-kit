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
import { join, resolve } from "node:path";
import test from "node:test";
import bs58 from "bs58";
import { findPda } from "../src/capsules/wire.js";
import {
  projectAuthorityAccounts,
  verifyProjectHistory,
} from "qavvi-agent-kit/solana/project-history";

const cli = resolve("cli/project-history.mjs");
const load = (name) => readFileSync("tests/fixtures/project-" + name + ".json");
const digest = (value) => createHash("sha256").update(value).digest("hex");
const slot = 485596323;
const direct = {
  mint: "F1GWmp725bKSEuMkc2sqiMyrzR3WqdbsGsmYoR1mpump",
  head: "3b7b259f5680c6afe2faf5c9bd04132d96a021175c93e046a1d02d29ccfeb46f",
  sha: "1b039561290b34199d47903a7c53142568c3d47dae52637a7893097fedc84b0f",
  bytes: load("authority-direct"),
  history: JSON.parse(load("qavvi")),
};
const shared = {
  mint: "3Wzia7X6653AeA1d4Cbpkk9cGMBoyDLVCpGa8vDQavvi",
  head: "fd78be75a6e336d669cd51a1b5af550238ce79bda1e07c163ffe16d61532ffa6",
  sha: "acd98bfb873a06af74eee17caaa55537adda5e343b71bb1d251ffc95806eb52d",
  bytes: load("authority-shared"),
  history: JSON.parse(load("mainnet-observation")).export,
};

function replaceOption(args, flag, value) {
  const index = args.indexOf(flag);
  assert.ok(index > 0);
  return args.with(index + 1, value);
}

function setup(t, sample = direct) {
  const cwd = mkdtempSync(join(tmpdir(), "history-authority-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = (file) => join(cwd, file);
  const put = (file, data) => writeFileSync(path(file), data);
  const { checkpoint } = verifyProjectHistory(sample.history, {
    expectedMint: sample.mint,
  });
  assert.equal(checkpoint.headHash, sample.head);
  put("export", JSON.stringify(sample.history));
  put("pin", JSON.stringify(checkpoint));
  put("snapshot", sample.bytes);
  const args = [
    "export",
    "--mint",
    sample.mint,
    "--checkpoint",
    "pin",
    "--authority-file",
    "snapshot",
    "--authority-sha256",
    sample.sha,
    "--minimum-slot",
    String(slot),
  ];
  const files = () =>
    readdirSync(cwd)
      .sort()
      .map((f) => [f, digest(readFileSync(path(f)))]);
  function run(argv, status, report = false) {
    const before = files();
    const child = spawnSync(
      process.execPath,
      [
        "--import=data:text/javascript," +
          encodeURIComponent(
            'import { Socket } from "node:net"; Socket.prototype.connect = globalThis.fetch = () => process.exit(77);',
          ),
        cli,
        ...argv,
      ],
      { cwd, encoding: "utf8", timeout: 15000 },
    );
    assert.ifError(child.error);
    assert.deepEqual(files(), before);
    assert.equal(child.status, status, child.stderr);
    if (!report) {
      assert.equal(child.stdout, "");
      assert.equal(
        child.stderr,
        status === 2
          ? "Invalid arguments. See node cli/project-history.mjs --help.\n"
          : "Could not verify the archived authority observation against the supplied pins.\n",
      );
      return;
    }
    assert.equal(child.stderr, "");
    return JSON.parse(child.stdout);
  }
  function replay(data, status = 1, report = false) {
    const bytes =
      typeof data === "string" || Buffer.isBuffer(data)
        ? data
        : JSON.stringify(data);
    put("snapshot", bytes);
    return run(
      replaceOption(args, "--authority-sha256", digest(bytes)),
      status,
      report,
    );
  }
  return { args, put, path, run, replay, checkpoint };
}

test("public archive reports bind both pins without echoing raw account or project data", (t) => {
  for (const sample of [direct, shared]) {
    const { run, args } = setup(t, sample);
    const revoked = sample === shared;
    assert.deepEqual(run(args, revoked ? 1 : 0, true), {
      source: "archived-rpc",
      mint: sample.mint,
      headHash: sample.head,
      observationSha256: sample.sha,
      minimumSlot: slot,
      slot,
      status: revoked ? "unavailable" : "match",
      role: revoked ? null : "curve-creator",
      reason: revoked ? "admin-revoked" : null,
      signedSplitStatus: revoked ? "match" : "not-declared",
      signaturesVerified: true,
      consensusVerified: false,
      currentAuthorityVerified: false,
      launchExecutionVerified: false,
      settlementVerified: false,
    });
  }
});

test("require all authority inputs and forbid ambiguous decisions or saving", (t) => {
  const { run, args } = setup(t);
  for (let i = 1; i < args.length; i += 2) {
    run([...args.slice(0, i), ...args.slice(i + 2)], 2);
    run([...args, ...args.slice(i, i + 2)], 2);
  }
  for (const extra of [
    ["--reference", "export"],
    ["--save-checkpoint", "new"],
    ["--require-unchanged"],
  ])
    run([...args, ...extra], 2);
  for (const bad of ["0", "01", "-1", "1.5", "1e4", "9007199254740992"])
    run(replaceOption(args, "--minimum-slot", bad), 2);
  run(replaceOption(args, "--authority-file", "  "), 2);
  run(replaceOption(args, "--authority-sha256", direct.sha.toUpperCase()), 2);
});

test("require the exact file bytes, a safe regular file, strict JSON and a trusted slot", (t) => {
  const { args, run, put, path, replay } = setup(t);
  run(replaceOption(args, "--minimum-slot", String(slot + 1)), 1);
  run(replaceOption(args, "--authority-sha256", shared.sha), 1);
  run(replaceOption(args, "--mint", shared.mint), 1);
  run([...args, "--key", "0".repeat(64)], 1);
  run([...args, "--creator", shared.mint], 1);
  put("snapshot", Buffer.concat([direct.bytes, Buffer.from("\n")]));
  run(args, 1);
  const raw = direct.bytes.toString();
  replay(raw.replace('"slot":', '"slot": 1, "slot":'));
  replay(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), direct.bytes]));
  replay(raw.padEnd(256 * 1024 + 1));
  assert.equal(replay(raw.padEnd(256 * 1024), 0, true).slot, slot);
  symlinkSync("snapshot", path("link"));
  run(replaceOption(args, "--authority-file", "link"), 1);
});

test("reject a changed signature or pin and even a valid extension of the trusted head", (t) => {
  const { args, put, run, replay, checkpoint } = setup(t);
  put("pin", JSON.stringify({ ...checkpoint, creator: shared.mint }));
  run(args, 1);
  put("pin", JSON.stringify(checkpoint));
  const forged = structuredClone(direct.history);
  forged.rows[0].record.walletSignature = "invalid";
  put("export", JSON.stringify(forged));
  run(args, 1);

  // Synthetic account data and signed test history. Even a matching creator
  // must not authorize an advance from a prior signed checkpoint.
  const history = JSON.parse(load("history"));
  const expectedMint = history.mint;
  const account = JSON.parse(direct.bytes);
  account.addresses = projectAuthorityAccounts(expectedMint);
  const data = account.accounts.value[0].data;
  const bytes = Buffer.from(data[0], "base64");
  const tip = verifyProjectHistory(history, { expectedMint }).checkpoint;
  bytes.set(bs58.decode(tip.creator), 49);
  data[0] = bytes.toString("base64");
  args[args.indexOf("--mint") + 1] = expectedMint;
  put("export", JSON.stringify(history));
  put("pin", JSON.stringify(tip));
  assert.equal(replay(account, 0, true).status, "match");
  const first = { mint: expectedMint, rows: history.rows.slice(0, 1) };
  put(
    "pin",
    JSON.stringify(verifyProjectHistory(first, { expectedMint }).checkpoint),
  );
  replay(account);
});

test("select only adjacent ordered pairs from the same bounded batch", (t) => {
  const a = JSON.parse(direct.bytes),
    b = JSON.parse(shared.bytes);
  for (const sample of [direct, shared]) {
    const { replay } = setup(t, sample);
    for (const order of [
      [a, b],
      [b, a],
    ]) {
      const batch = {
        genesisHash: a.genesisHash,
        addresses: order.flatMap((o) => o.addresses),
        accounts: {
          context: { slot },
          value: order.flatMap((o) => o.accounts.value),
        },
      };
      const output = replay(batch, sample === direct ? 0 : 1, true);
      assert.equal(output.status, sample === direct ? "match" : "unavailable");
      assert.equal(output.observationSha256, digest(JSON.stringify(batch)));
    }
  }
  const { replay } = setup(t);
  const ids = [...a.addresses, ...b.addresses];
  const entries = [...a.accounts.value, ...b.accounts.value];
  const batch = (addresses, value = entries) => ({
    ...a,
    addresses,
    accounts: { context: { slot }, value },
  });
  replay(
    batch(
      [ids[2], ids[0], ids[1], ids[3]],
      [entries[2], entries[0], entries[1], entries[3]],
    ),
  );
  replay(batch([ids[0], ids[3], ids[2], ids[1]]));
  replay(batch([...a.addresses, ...a.addresses]));
  replay(batch([...a.addresses, "bogus", ids[3]]));
  replay(batch(ids, entries.slice(0, 3)));
  replay(batch(ids.slice(0, 3), entries.slice(0, 3)));
  replay(
    batch(ids, [...entries.slice(0, 3), { ...entries[3], pubkey: ids[2] }]),
  );
  const others = Array.from({ length: 100 }, (_, i) =>
    bs58.encode(Buffer.alloc(32, i + 1)),
  );
  const padded = (ids) =>
    batch(
      [...ids, ...a.addresses],
      [...ids.map(() => null), ...a.accounts.value],
    );
  assert.equal(replay(padded(others.slice(2)), 0, true).status, "match");
  replay(padded(others));
});

test("separate mismatches from invalid observations and never promote fee recipients", (t) => {
  const { replay } = setup(t);
  const a = JSON.parse(direct.bytes),
    b = JSON.parse(shared.bytes);
  replay(b);
  replay({ ...a, genesisHash: "different" });
  replay({ ...a, extra: "https://untrusted.invalid/" });
  replay({ ...a, addresses: [...a.addresses].reverse() });
  replay({
    ...a,
    accounts: { ...a.accounts, value: [...a.accounts.value].reverse() },
  });
  const data = a.accounts.value[0].data;
  const raw = Buffer.from(data[0], "base64");
  raw.set(bs58.decode(shared.mint), 49);
  data[0] = raw.toString("base64");
  assert.equal(replay(a, 1, true).status, "mismatch");
  const config = b.accounts.value[1].data;
  const edited = Buffer.from(config[0], "base64");
  edited[75] = 0;
  config[0] = edited.toString("base64");
  const result = setup(t, shared).replay(b, 1, true);
  assert.equal(result.status, "match");
  assert.equal(result.signedSplitStatus, "mismatch");
});

const splitFlag = "--require-signed-split";

test("the allocation policy changes only the decision, never the creator finding", (t) => {
  for (const sample of [shared, direct]) {
    const { args, run } = setup(t, sample);
    const allowed = sample === shared;
    const original = run(args, allowed ? 1 : 0, true);
    assert.deepEqual(run([...args, splitFlag], allowed ? 0 : 1, true), {
      ...original,
      policy: "signed-split",
      allowed,
    });
  }
});

test("allocation checks cannot fall back to enrollment or bypass the pinned inputs", (t) => {
  const { args, run, put, checkpoint } = setup(t, shared);
  args.push(splitFlag);
  run(["export", "--mint", shared.mint, splitFlag], 2);
  run(["export", "--mint", shared.mint, "--checkpoint", "pin", splitFlag], 2);
  for (let i = 1; i < args.length - 1; i += 2)
    run([...args.slice(0, i), ...args.slice(i + 2)], 2);
  for (const extra of [
    [splitFlag],
    ["--require-unchanged"],
    ["--reference", "export"],
    ["--save-checkpoint", "new"],
  ])
    run([...args, ...extra], 2);
  run(replaceOption(args, "--minimum-slot", String(slot + 1)), 1);
  run(replaceOption(args, "--authority-sha256", direct.sha), 1);
  run(replaceOption(args, "--mint", direct.mint), 1);
  put("pin", JSON.stringify({ ...checkpoint, headHash: direct.head }));
  run(args, 1);
  put("pin", JSON.stringify(checkpoint));
  for (const key of ["walletSignature", "signature"]) {
    const forged = structuredClone(shared.history);
    forged.rows[0].record[key] = "invalid";
    put("export", JSON.stringify(forged));
    run(args, 1);
  }
});

test("a plausible 90/10 account cannot supply a missing signed declaration", (t) => {
  const { args, replay, checkpoint } = setup(t, direct);
  args.push(splitFlag);
  // Synthetic linked configuration for the public registration. The
  // account data and the RPC's extra claim cannot change the signed record.
  const sample = JSON.parse(shared.bytes);
  sample.addresses = projectAuthorityAccounts(direct.mint);
  const [curve, config] = sample.accounts.value;
  const mint = bs58.decode(direct.mint);
  const creator = bs58.decode(checkpoint.creator);
  const linked = Buffer.from(curve.data[0], "base64");
  linked.set(bs58.decode(sample.addresses[1]), 49);
  curve.data[0] = linked.toString("base64");
  const data = Buffer.from(config.data[0], "base64");
  data[8] = findPda([Buffer.from("sharing-config"), mint], config.owner).bump;
  data.set(mint, 11);
  data.set(creator, 43);
  data.set(creator, 80);
  config.data[0] = data.toString("base64");
  sample.accounts.signedSplitStatus = "match";
  const result = replay(sample, 1, true);
  assert.equal(result.reason, "admin-revoked");
  assert.equal(result.signedSplitStatus, "not-declared");
  assert.equal(result.allowed, false);
});

test("only the signed addresses and shares in a linked, locked configuration pass", (t) => {
  const { args, replay, checkpoint } = setup(t, shared);
  args.push(splitFlag);
  function edit(index, change) {
    const sample = JSON.parse(shared.bytes);
    const data = sample.accounts.value[index].data;
    const bytes = Buffer.from(data[0], "base64");
    change(bytes);
    data[0] = bytes.toString("base64");
    return sample;
  }
  function blocked(sample, expected = "mismatch") {
    const report = replay(sample, 1, true);
    assert.equal(report.policy, "signed-split");
    assert.equal(report.allowed, false);
    assert.equal(report.signedSplitStatus, expected);
    return report;
  }
  for (const index of [0, 1]) {
    const missing = JSON.parse(shared.bytes);
    missing.accounts.value[index] = null;
    blocked(missing, "unavailable");
  }
  // Even a matching creator address cannot compensate for a detached
  // allocation or a sharing admin who can still edit it.
  const detached = edit(0, (b) => b.set(bs58.decode(checkpoint.creator), 49));
  assert.equal(blocked(detached).status, "match");
  assert.equal(blocked(edit(1, (b) => (b[75] = 0))).status, "match");
  blocked(edit(1, (b) => (b[10] = 0)));
  blocked(edit(1, (b) => (b[9] = 1)));
  blocked(edit(0, (b) => (b[124] = 1)));
  blocked(edit(0, (b) => b.set(bs58.decode(direct.mint), 83)));
  blocked(edit(1, (b) => b.set(bs58.decode(direct.mint), 114)));
  blocked(
    edit(1, (b) => {
      b.writeUInt16LE(8999, 112);
      b.writeUInt16LE(1001, 146);
    }),
  );
  // Malformed totals produce no decision. Reordering whole entries is valid.
  replay(edit(1, (b) => b.writeUInt16LE(999, 146)));
  const reordered = edit(1, (b) => {
    const first = Buffer.from(b.subarray(80, 114));
    b.copyWithin(80, 114, 148);
    b.set(first, 114);
  });
  const report = replay(reordered, 0, true);
  assert.equal(report.allowed, true);
  assert.equal(report.reason, "admin-revoked");
});
