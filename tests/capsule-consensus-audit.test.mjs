import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  auditConsensus,
  requireMatchingConsensus,
} from "../cli/consensus-audit.mjs";
import { verifyConsensusNative } from "../cli/consensus-audit-native.mjs";
import {
  finalityEpochDigest,
  replayFinalityBundle,
} from "../src/capsules/finality.js";

const [major, minor] = process.versions.node.split(".").map(Number);
const supported = major > 24 || (major === 24 && minor >= 8);
const native = supported ? test : test.skip;
const path = (s) => fileURLToPath(new URL("../" + s, import.meta.url));
const demo = (name) => path("examples/solana/finality-demo/" + name + ".json");
const sample = ["bundle", "trust", "target"].map((name) =>
  JSON.parse(readFileSync(demo(name), "utf8")),
);
const copy = () => structuredClone(sample);
const reject = (args) => {
  assert.throws(() => verifyConsensusNative(...args));
  assert.throws(() => replayFinalityBundle(...args));
  assert.throws(() => auditConsensus(...args), {
    code: "QAVVI_AUDIT_REJECTED",
  });
};
const guard =
  "globalThis.fetch = () => { throw Error('Unexpected network access') };";
function cli(args, setup = "") {
  const init = "data:text/javascript," + encodeURIComponent(guard + setup);
  return spawnSync(
    process.execPath,
    ["--import", init, path("cli/consensus-audit.mjs"), ...args],
    {
      encoding: "utf8",
      timeout: 15000,
    },
  );
}

beforeEach((t) => {
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network access"),
  );
});

test("file mode requires separate trust, proof and target, rejects endpoints and never echoes input", () => {
  const secret = "do-not-echo-untrusted-argument";
  assert.match(cli(["--help"]).stdout, /SIMD-0772/);
  for (const args of [
    ["--demo", "--rpc", secret],
    ["--trust", demo("trust"), "--proof", demo("bundle")],
    [
      "--trust",
      secret,
      "--proof",
      demo("bundle"),
      "--slot",
      "1250",
      "--block-id",
      sample[2].blockId,
    ],
  ]) {
    const run = cli(args);
    assert.equal(run.status, 2);
    assert.equal(run.stdout, "");
    assert.ok(!run.stderr.includes(secret));
  }
});

if (!supported) {
  test("unsupported Node versions fail closed without a Noble-only fallback", () => {
    const run = cli(["--demo"]);
    assert.equal(run.status, 2);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /24\.8/);
    assert.throws(() => auditConsensus(...sample), {
      code: "QAVVI_AUDIT_RUNTIME",
    });
  });
}

native(
  "the two verifiers agree on every continuity transition and target certificate",
  () => {
    const inputs = copy();
    const report = auditConsensus(...inputs);
    assert.deepEqual(inputs, sample);
    assert.equal(report.agreement, true);
    assert.equal(report.result.kind, "direct");
    assert.equal(report.result.scope, "block-only");
    assert.equal(report.result.draft, true);
    assert.equal(report.networkActivationVerified, false);
    assert.equal(report.transactionInclusionVerified, false);
    assert.equal(report.settlementVerified, false);
    assert.equal(report.result.certificate.countedAccounts, 2);
    assert.deepEqual(
      report.trace.map((t) => [
        t.epoch,
        t.current.signed,
        t.next.signed,
        t.missingEpoch,
        t.lastVerifiedSlot,
      ]),
      [
        ["10", "60", "60", null, "1050"],
        ["12", "61", "68", "11", "1050"],
        ["11", "65", "62", null, "1250"],
      ],
    );
    const [bundle] = inputs;
    for (const row of bundle.epochs) row.validators.reverse();
    for (const proof of bundle.proofs) proof.chunks.reverse();
    assert.deepEqual(auditConsensus(...inputs), report);
    bundle.proofs.reverse();
    const reverse = auditConsensus(...inputs);
    assert.deepEqual(reverse.result, report.result);
    assert.equal(reverse.trace[0].missingEpoch, "10");
    assert.equal(reverse.trace[0].lastVerifiedSlot, null);
    assert.equal(reverse.trace.at(-1).lastVerifiedSlot, "1250");
  },
);

native(
  "offline CLI passes both demo and explicit files, refuses a substituted block",
  () => {
    const demoRun = cli(["--demo"]);
    assert.equal(demoRun.status, 0, demoRun.stderr);
    const demoOutput = JSON.parse(demoRun.stdout);
    assert.equal(demoOutput.source, "synthetic-demo");
    const args = [
      "--trust",
      demo("trust"),
      "--proof",
      demo("bundle"),
      "--slot",
      sample[2].slot,
      "--block-id",
      sample[2].blockId,
    ];
    const external = cli(args);
    assert.equal(external.status, 0, external.stderr);
    assert.deepEqual(JSON.parse(external.stdout), {
      ...demoOutput,
      source: "caller-supplied",
    });
    const bad = cli(args.with(-1, sample[0].proofs[0].blockId));
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, "");
    assert.match(bad.stderr, /Both verifiers rejected/);
  },
);

// Rebuild synthetic external pins with the SDK for boundary tests. The
// independent path must reproduce them from its own byte serialization.
function repin([bundle, trust]) {
  trust.epochDigests = bundle.epochs.map((e) =>
    finalityEpochDigest({
      ...e,
      validators: e.validators.map((v) => ({
        ...v,
        publicKey: Buffer.from(v.publicKey, "base64"),
      })),
    }),
  );
}

native(
  "exact integer thresholds include non-voters and exclude departed accounts",
  () => {
    for (const index of [0, 1]) {
      const inputs = copy();
      inputs[0].epochs[index].validators[2].stake = "41";
      repin(inputs);
      reject(inputs);
    }
    const inputs = copy();
    const [bundle, trust, target] = inputs;
    bundle.epochs.length = 2;
    bundle.proofs.length = 1;
    target.slot = bundle.proofs[0].slot;
    target.blockId = bundle.proofs[0].blockId;
    // One account leaves. Its signed weight in the earlier epoch cannot count.
    const [now, later] = bundle.epochs;
    later.validators.splice(1, 1);
    now.validators[0].stake = "59";
    now.validators[1].stake = "1";
    later.validators[0].stake = "60";
    repin(inputs);
    reject(inputs);
    now.validators[0].stake = "60";
    now.validators[2].stake = "39";
    repin(inputs);
    assert.equal(trust.epochDigests.length, 2);
    const result = auditConsensus(...inputs).result;
    assert.equal(result.certificate.countedAccounts, 1);
    assert.equal(result.certificate.current.signed, "60");
  },
);

native(
  "a public OpenSSL vote at a large slot uses exact weights above Number precision",
  () => {
    const vector = JSON.parse(
      readFileSync(path("tests/fixtures/simd0772-vote.json"), "utf8"),
    );
    const [bundle, trust] = copy();
    const { slot, blockId, publicKeyBase64, voteAccount, shredVersion } =
      vector;
    const target = { slot, blockId };
    Object.assign(trust, { activationSlot: slot, shredVersion });
    bundle.epochs.length = 2;
    for (const [index, row] of bundle.epochs.entries()) {
      row.firstSlot = row.lastSlot = String(BigInt(slot) + BigInt(index));
      row.validators = [
        {
          voteAccount,
          publicKey: publicKeyBase64,
          stake: "18000000000000000000",
        },
        { ...row.validators[2], stake: "12000000000000000000" },
      ];
    }
    bundle.proofs = [
      { ...target, epoch: trust.activationEpoch, chunks: vector.chunksBase64 },
    ];
    const inputs = [bundle, trust, target];
    repin(inputs);
    const report = auditConsensus(...inputs);
    assert.equal(report.result.certificate.next.total, "30000000000000000000");
    bundle.epochs[1].validators[1].stake = "12000000000000000001";
    repin(inputs);
    reject(inputs);
  },
);

native(
  "wrong trust, keys, boundaries, duplicates and discontinuities fail both engines",
  () => {
    for (const alter of [
      (b) => {
        b.revision = "other";
      },
      (b, t) => {
        b.trust = t;
      },
      (b, t) => {
        t.epochDigests[0] = "0".repeat(64);
      },
      (b, t) => {
        t.activationSlot = "1051";
      },
      (b, t) => {
        t.shredVersion++;
      },
      (b, t) => {
        t.activationEpoch = "18446744073709551615";
      },
      (b, t, a) => {
        a.slot = "01250";
      },
      (b) => b.epochs.reverse(),
      (b) => b.proofs.pop(),
      (b) => b.proofs.push(b.proofs[0]),
      (b) => {
        b.proofs[1].epoch = "11";
      },
      (b) => {
        b.epochs[0].validators[0].stake = "41";
      },
      (b) => {
        b.epochs[0].validators[0].publicKey =
          b.epochs[0].validators[1].publicKey;
      },
      (b) => {
        b.epochs[0].validators[1].voteAccount =
          b.epochs[0].validators[0].voteAccount;
      },
    ]) {
      const inputs = copy();
      alter(...inputs);
      reject(inputs);
    }
    const rotated = copy();
    rotated[0].epochs[1].validators[1].publicKey =
      rotated[0].epochs[2].validators[1].publicKey;
    repin(rotated);
    reject(rotated);
    const gap = copy();
    gap[0].epochs[1].firstSlot = "1101";
    repin(gap);
    reject(gap);
  },
);

native(
  "datagrams bind every part to version, target, account and signature",
  () => {
    for (const offset of [0, 1, 2, 4, 12, 44, 76, 1155]) {
      const inputs = copy();
      const chunks = inputs[0].proofs[0].chunks;
      const bytes = Buffer.from(chunks[0], "base64");
      bytes[offset] ^= 1;
      chunks[0] = bytes.toString("base64");
      reject(inputs);
    }
    for (const mutate of [
      (c) => c.pop(),
      (c) => c.splice(0, 3),
      (c) => c.splice(1, 1, c[0]),
      (c) => c.push(...c.slice(0, 3)),
      (c) => {
        c[0] = c[0].slice(0, -1) + " ";
      },
      (c) => {
        c[0] = c[0].slice(0, -4);
      },
    ]) {
      const inputs = copy();
      mutate(inputs[0].proofs[0].chunks);
      reject(inputs);
    }
  },
);

native(
  "both verdict differences and output differences stop the audit",
  (t) => {
    const report = verifyConsensusNative(...sample);
    const code = "QAVVI_AUDIT_DISAGREEMENT";
    for (const alter of [
      (r) => {
        r.result.certificate.current.signed = "0";
      },
      (r) => {
        r.trace[1].missingEpoch = null;
      },
      (r) => {
        r.result.blockId = sample[0].proofs[0].blockId;
      },
    ]) {
      const changed = structuredClone(report);
      alter(changed);
      assert.throws(() => requireMatchingConsensus(report, changed), { code });
    }
    assert.throws(() => requireMatchingConsensus(report, null), { code });
    const verify = crypto.verify;
    const calls = t.mock.method(
      crypto,
      "verify",
      (alg, message, options, sig) => {
        // Removing the context must invalidate the same signature.
        return verify(alg, message, options.key, sig);
      },
    );
    assert.throws(() => auditConsensus(...sample), { code });
    assert.equal(calls.mock.callCount(), 1);
    const run = cli(
      ["--demo"],
      "import crypto from 'node:crypto'; crypto.verify=()=>false;",
    );
    assert.equal(run.status, 1);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /disagree/);
  },
);

native("custom iterators cannot replace packet contents between engines", () => {
  const inputs = copy();
  let called = false;
  inputs[0].proofs[0].chunks[Symbol.iterator] = function* () {
    called = true;
  };
  assert.throws(() => auditConsensus(...inputs), {
    code: "QAVVI_AUDIT_DISAGREEMENT",
  });
  assert.equal(called, false);
});
