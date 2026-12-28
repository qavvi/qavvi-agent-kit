// Run separately from the offline suite. Only npm needs the public registry.
// Pass the GitHub release asset as a file so its digest is checked before use.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const sdk = "@pq402xyz/sdk";
const capsules = "@qavvi/capsules";
const sdkVersion = "0.9.1";
const peer = "^0.32.0 || ^0.33.0";
const releaseHash =
  "72997f0c4eb35eb25c0ed0f6e18914136295454b577ded7bbc9f7df6dfedc672";
const fixtureHash =
  "c595f3cec3993940ac5e6734f9bdb402eba369ceb948ad6d198ed124d2f29808";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Run a copy inside the separate SDK project. ESM resolves the optional peer
// from its parent, with no hooks, edited manifests or npm peer overrides.
async function probe(fixture) {
  let requests = 0;
  globalThis.fetch = () => {
    requests++;
    throw Error("Unexpected network request in the offline probe.");
  };
  const fromHook = createRequire(import.meta.resolve("@pq402xyz/sdk/qavvi"));
  const parent = new URL("../node_modules/@qavvi/capsules/", import.meta.url);
  assert(import.meta.resolve(capsules).startsWith(parent.href));
  assert.equal(
    fromHook.resolve(capsules),
    fileURLToPath(import.meta.resolve(capsules)),
  );
  const hooks = await import("@pq402xyz/sdk/qavvi");
  await hooks.requireQavvi();
  const functions = {
    "": [
      "createTransferMessage",
      "reviewTransfer",
      "reviewSolanaTransaction",
      "inspectSolanaTransaction",
    ],
    "/tdx/verify": ["createTdxVerifier"],
    "/http": ["capsuleHttpTransport"],
    "/payment": ["reviewMainnetPayment"],
    "/usdc": ["createMainnetUsdcPayment", "reviewMainnetUsdcPayment"],
  };
  for (const [suffix, names] of Object.entries(functions)) {
    const api = await import(capsules + suffix);
    for (const name of names) assert.equal(typeof api[name], "function", name);
  }
  assert.equal(typeof hooks.createQavviBridgeGuard(), "function");
  assert.equal(typeof hooks.createQavviBridgeReview(), "function");

  // Exercise both Bridge paths up to local validation. Neither challenge is
  // valid, so the worker must never receive a request.
  const payment = {
    payer: "8TT2EwWMSs4s4jtVzwki1c4HCDvF4shACDEL6VcRagPh",
    payTo: "BWMTmWHVGxxau8eZvLwAHQBEUYR3t2Dt3BxX6EeEtWUQ",
    recentBlockhash: "HeMUTzxZ2S1EsBGhC8gHtGvJiXmKiR9Kn8soNYV9PwQa",
    challenge: "invalid",
  };
  await assert.rejects(
    hooks.reviewBridgeSolPaymentWithQavvi({ ...payment, lamports: "1" }),
    /payment challenge/i,
  );
  await assert.rejects(
    hooks.reviewBridgeUsdcPaymentWithQavvi({ ...payment, amount: "1" }),
    /payment challenge/i,
  );

  const { inspectTypedTransaction } = await import(
    "@qavvi/capsules/typed-signers"
  );
  const pq = await import("@pq402xyz/sdk");
  const bytes = new Uint8Array(readFileSync(fixture));
  assert.equal(sha256(bytes), fixtureHash);
  const checked = inspectTypedTransaction(bytes);
  const tx = pq.parseTransactionV2(bytes);
  assert.equal(checked.signaturesVerified && checked.allMlDsa44, true);
  assert.equal(checked.messageSha256, sha256(tx.message));
  assert.equal(checked.signers.length, 2);
  assert.equal(tx.signatures.length, 2);
  const [feePayer, payer] = tx.addresses.map(pq.base58Encode);
  for (const i of [0, 1]) {
    assert.equal(checked.signers[i].address, pq.base58Encode(tx.addresses[i]));
    assert.equal(pq.verifyTypedSignature(tx, i), true);
  }
  assert.deepEqual(pq.findSystemTransfer(tx), {
    fromIndex: 1,
    toIndex: 0,
    lamports: 1000n,
  });
  // A fixed genesis response lets the real Edgenet hook call the installed
  // transfer policy. The limit deliberately stops it before hardware review.
  const guard = hooks.createQavviEdgenetGuard({
    maxLamports: 999n,
    rpc: {
      async call(method) {
        assert.equal(method, "getGenesisHash");
        return "AE5oKD8UMTERYvmqBFaUepp6YFXUHzaeZfsxm4swKqFC";
      },
    },
  });
  await assert.rejects(
    guard({
      network: pq.NETWORK_EDGENET_PQ,
      feePayer,
      payer,
      payTo: feePayer,
      amount: "1000",
      recentBlockhash: pq.base58Encode(tx.lifetimeSpecifier),
      message: tx.message,
      transaction: pq.transactionIdHex(tx.message),
    }),
    (error) =>
      error instanceof hooks.QavviPolicyError &&
      error.reason === "Transfer exceeds the lamport limit." &&
      error.amount === "1000" &&
      error.maxLamports === "999",
  );
  assert.equal(requests, 0);
  return {
    requireQavvi: true,
    publicFunctions: Object.values(functions).flat().length,
    invalidBridgeChallengesRejected: ["SOL", "USDC"],
    dualSignaturesVerifiedByBoth: true,
    overLimitRefused: true,
    hardwareVerified: false,
  };
}

function matrix(input) {
  const bytes = readFileSync(input);
  assert.equal(
    sha256(bytes),
    releaseHash,
    "Unexpected Capsules 0.36.0 tarball.",
  );
  const root = mkdtempSync(join(tmpdir(), "pq402-compat-"));
  const env = {
    PATH: dirname(process.execPath) + delimiter + process.env.PATH,
    HOME: root,
    TMPDIR: root,
    npm_config_cache: join(root, "cache"),
    npm_config_registry: "https://registry.npmjs.org/",
    npm_config_userconfig: join(root, "user.npmrc"),
    npm_config_globalconfig: join(root, "global.npmrc"),
    npm_config_update_notifier: "false",
  };
  function run(cwd, command, args) {
    const result = spawnSync(command, args, {
      cwd,
      env,
      encoding: "utf8",
      timeout: 120_000,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw Error(result.stderr || "Subprocess failed.");
    return result.stdout.trim();
  }

  function install(dir, dependencies) {
    mkdirSync(dir);
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ private: true, dependencies }),
    );
    run(dir, "npm", [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--prefer-offline",
    ]);
    for (const [name, spec] of Object.entries(dependencies)) {
      const path = join(dir, "node_modules", name, "package.json");
      const pkg = JSON.parse(readFileSync(path, "utf8"));
      assert.equal(pkg.name, name);
      assert.equal(pkg.version, spec.startsWith("file:") ? "0.36.0" : spec);
      if (name === sdk) {
        assert.equal(pkg.peerDependencies[capsules], peer);
        assert.equal(pkg.peerDependenciesMeta[capsules].optional, true);
      }
    }
  }

  try {
    const release = join(root, "qavvi-capsules-0.36.0.tgz");
    writeFileSync(release, bytes);
    const npm = run(root, "npm", ["--version"]);
    const rows = [];
    for (const version of ["0.33.0", "0.35.0", "0.36.0"]) {
      const github = version === "0.36.0";
      const pkg = { [capsules]: github ? "file:" + release : version };
      const stock = join(root, "stock");
      let resolution = "installed";
      try {
        install(stock, { ...pkg, [sdk]: sdkVersion });
      } catch (error) {
        // Only classify an explicit conflict with this specific optional peer.
        if (
          !error.message.includes("ERESOLVE") ||
          !error.message.includes(
            'peerOptional @qavvi/capsules@"' + peer + '"',
          ) ||
          !error.message.includes(sdk + "@" + sdkVersion)
        )
          throw error;
        resolution = "ERESOLVE";
      } finally {
        rmSync(stock, { recursive: true, force: true });
      }

      const parent = join(root, "runtime");
      const child = join(parent, "sdk");
      install(parent, pkg);
      install(child, { [sdk]: sdkVersion });
      copyFileSync(new URL(import.meta.url), join(child, "probe.mjs"));
      const fixture = fileURLToPath(
        new URL("./fixtures/edgenet_settlement.bin", import.meta.url),
      );
      const result = run(child, process.execPath, [
        "probe.mjs",
        "--probe",
        fixture,
      ]);
      rows.push({
        capsules: version,
        source: github ? "github" : "npm",
        stock: resolution,
        isolated: JSON.parse(result),
      });
      rmSync(parent, { recursive: true, force: true });
    }
    console.log(
      JSON.stringify(
        { node: process.version, npm, sdkVersion, peer, releaseHash, rows },
        null,
        2,
      ),
    );
    assert.deepEqual(
      rows.map((row) => row.stock),
      ["installed", "ERESOLVE", "ERESOLVE"],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv.length === 4 && process.argv[2] === "--probe") {
  console.log(JSON.stringify(await probe(process.argv[3])));
} else if (process.argv.length === 3) {
  matrix(process.argv[2]);
} else {
  console.error(
    "Run node compatibility.mjs /path/to/qavvi-capsules-0.36.0.tgz",
  );
  process.exitCode = 2;
}
