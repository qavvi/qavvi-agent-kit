// Exercise a packed SDK as a consumer. Neither the SDK checkout nor the
// optional browser tools participate in resolution of the app's imports.
import assert from "node:assert/strict";
import { checkCheckout } from "./checkout.mjs";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const [, , archive, tools] = process.argv;
if (process.argv.length !== 4 || !archive.endsWith(".tgz"))
  throw Error("Usage: node scripts/browser-check/check.mjs SDK.tgz TOOLS_DIR");
const load = createRequire(resolve(tools, "package.json"));
const { build } = load("esbuild");
const { chromium } = load("playwright");
await test("Packed SDK in offline Chromium", async (t) => {
  const app = await mkdtemp(join(tmpdir(), "capsules-browser-"));
  t.after(() => rm(app, { recursive: true, force: true }));
  const manifest = join(app, "package.json");
  await writeFile(manifest, '{"private":true}');
  execFileSync(
    "npm",
    [
      "install",
      "--offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--no-update-notifier",
      resolve(archive),
    ],
    { cwd: app, stdio: "inherit" },
  );
  const installed = createRequire(manifest);
  const sdk = (name) =>
    import(pathToFileURL(installed.resolve("@qavvi/capsules/" + name)));
  const { createAuthorityLock } = await sdk("authority-lock");
  const { authorityApprovalBytes, assembleAuthorityApproval } =
    await sdk("authority-approval");
  const { createMainnetUsdcPayment } = await sdk("usdc");
  const { ml_dsa65 } = await import(
    pathToFileURL(installed.resolve("@noble/post-quantum/ml-dsa.js"))
  );

  function bundle(contents) {
    return build({
      stdin: { contents, resolveDir: app },
      bundle: true,
      platform: "browser",
      format: "iife",
      globalName: "capsules",
      write: false,
      logLevel: "silent",
    });
  }
  for (const path of ["payment/server", "order-store", "postgres-store"]) {
    const name = "@qavvi/capsules/" + path;
    await t.test(name + " is Node-only", async () => {
      installed.resolve(name);
      await assert.rejects(bundle('export * from "' + name + '"'), (e) =>
        e.errors?.some(
          (error) => error.text === 'Could not resolve "' + name + '"',
        ),
      );
    });
  }

  const result = await bundle(`
    export * as lock from "@qavvi/capsules/authority-lock";
    export * as approval from "@qavvi/capsules/authority-approval";
    export * as usdc from "@qavvi/capsules/usdc";
  `);
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({
    offline: true,
    serviceWorkers: "block",
  });
  let requests = 0;
  page.on("request", () => requests++);
  await page.addScriptTag({ content: result.outputFiles[0].text });
  const row = JSON.parse(
    await readFile(
      new URL("../../tests/fixtures/authorities/qavvi.json", import.meta.url),
      "utf8",
    ),
  );
  const { text, sha256 } = createAuthorityLock([row], {
    addresses: [row.address],
  });
  const pins = {
    sha256,
    genesisHash: row.genesisHash,
    applicationId: "offline.browser-test",
  };
  const issuedAt = 1800000000;
  const metadata = { ...pins, sequence: 1, issuedAt, expiresAt: issuedAt + 60 };
  const bytes = authorityApprovalBytes(text, metadata);
  function endorse() {
    const { publicKey, secretKey } = ml_dsa65.keygen();
    try {
      return {
        publicKeyBase64: Buffer.from(publicKey).toString("base64"),
        signatureBase64: Buffer.from(ml_dsa65.sign(bytes, secretKey)).toString(
          "base64",
        ),
      };
    } finally {
      secretKey.fill(0);
    }
  }
  const signatures = [endorse(), endorse()];
  const approval = assembleAuthorityApproval(text, metadata, signatures);
  const policy = {
    ...pins,
    publicKeys: signatures.map((s) => s.publicKeyBase64),
    threshold: 2,
    minSequence: 1,
    now: issuedAt,
  };
  const verify = (record = approval, rule = policy) =>
    page.evaluate(
      ({ text, record, rule }) =>
        capsules.approval.verifyAuthorityApproval(text, record, rule),
      { text, record, rule },
    );

  await t.test("Chromium checks the pinned public mint snapshot", async () => {
    const result = await page.evaluate(
      ({ text, row, sha256 }) =>
        capsules.lock.checkAuthorityLock(text, [row], { sha256 }),
      { text, row, sha256 },
    );
    assert.equal(result.matched, true);
    assert.equal(result.consensusVerified, false);
  });
  await t.test("Chromium rejects a changed lock before approval", async () => {
    await assert.rejects(
      page.evaluate(
        ({ text, sha256 }) =>
          capsules.lock.parseAuthorityLock(text, { sha256 }),
        { text: text + " ", sha256 },
      ),
      /checksum mismatch/,
    );
  });
  await t.test(
    "Chromium verifies both ephemeral ML-DSA-65 approvals",
    async () => {
      const proof = await verify();
      assert.equal(proof.verified, true);
      assert.equal(proof.signers.length, 2);
      assert.equal(proof.sha256, sha256);
      assert.equal(proof.consensusVerified, false);
    },
  );
  await t.test("One valid signature cannot satisfy the pair", async () => {
    const partial = assembleAuthorityApproval(text, metadata, [signatures[0]]);
    await assert.rejects(verify(partial), /count outside policy/);
  });
  await t.test(
    "A changed release sequence invalidates the signatures",
    async () => {
      const changed = JSON.parse(approval);
      changed.statement.sequence++;
      await assert.rejects(
        verify(JSON.stringify(changed, null, 2) + "\n"),
        /Invalid authority approval signature/,
      );
    },
  );
  await t.test("An expired approval fails at the exact cutoff", async () => {
    await assert.rejects(
      verify(approval, { ...policy, now: metadata.expiresAt }),
      /time window/,
    );
  });

  // Public example addresses and a synthetic blockhash of 32 repeated bytes.
  const terms = {
    sender: "8VkYENhMpecLZhdqyz94rSraFByaLMKP1ojhnRmGKDo9",
    recipient: "8TT2EwWMSs4s4jtVzwki1c4HCDvF4shACDEL6VcRagPh",
    amount: "1000000",
    recentBlockhash: "97GUB8tDxneBjs1uLr9Fv3cYJ4F9pdPQ3xyjzcNteyhq",
  };
  await t.test(
    "Chromium and Node produce identical unsigned 1 USDC messages",
    async () => {
      const wire = await page.evaluate((terms) => {
        const { usdc } = capsules;
        return Array.from(
          usdc.createMainnetUsdcPayment({
            ...terms,
            amount: usdc.parseUsdcAmount("1"),
          }),
        );
      }, terms);
      assert.equal(wire.length, 216);
      assert.deepEqual(wire, Array.from(createMainnetUsdcPayment(terms)));
    },
  );
  await t.test(
    "A mismatched amount fails before any network request",
    async () => {
      await assert.rejects(
        page.evaluate((terms) => {
          const { usdc } = capsules;
          return usdc.reviewMainnetUsdcPayment({
            message: usdc.createMainnetUsdcPayment(terms),
            sender: terms.sender,
            recipient: terms.recipient,
            amount: "1000001",
            challenge: "11".repeat(32),
          });
        }, terms),
        /exact USDC amount/,
      );
      assert.equal(requests, 0);
    },
  );
  await checkCheckout({ t, browser, bundle, installed });
});
