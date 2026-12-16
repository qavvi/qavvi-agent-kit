import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  createSolanaWorker,
  enrollTdxWalletWorker,
  createTokenTransferMessage,
  reviewSolanaTransaction,
  inspectSolanaTransaction,
  verifySolanaCapsule,
  checkBeforeSigning,
  reviewSolanaTransfer,
} from "qavvi-agent-kit/solana";
import {
  capsuleHttpTransport,
  handleCapsuleRequest,
} from "qavvi-agent-kit/solana/http";

const policy = {
  kind: "spl-transfer",
  genesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
  sender: "29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2",
  recipient: "3JF3sEqM796hk5WFqA6EtmEwJQ9quALszsfJyvXNQKy3",
  mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  decimals: 6,
  maxAmount: "2000000",
};
const message = createTokenTransferMessage({
  ...policy,
  amount: "1000000",
  format: "v0",
  recentBlockhash: "4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4",
});
const hash = () => randomBytes(32).toString("hex");

// Test only the protocol hooks here. The separate DCAP tests use Intel evidence.
async function setup(t, walletPolicy = false) {
  const key = randomBytes(32);
  function attest(bytes) {
    assert.equal(bytes.length, 64);
    const quote = Buffer.alloc(16384);
    createHmac("sha256", key).update(bytes).digest().copy(quote);
    return quote;
  }
  const verifyHardware = ({ reportData, quote }) =>
    attest(reportData).equals(quote);
  const seed = randomBytes(32);
  const worker = await createSolanaWorker({
    seed,
    ...(walletPolicy ? { walletPolicy } : { policy }),
    attest,
  });
  t.after(() => worker.close());
  return {
    worker,
    seed,
    input: {
      walletPolicy,
      workerPin: worker.fingerprint,
      policy,
      message,
      verifyHardware,
      challenge: hash(),
      transport: worker,
    },
  };
}

test("SPL review on attestation route binds a fresh nonce and every manifest field, including both keys", async (t) => {
  const { worker, input } = await setup(t);
  const calls = [];
  const transport = capsuleHttpTransport({
    url: "https://test.invalid/capsules",
    fetch: (url, init) => {
      calls.push(new URL(url).pathname);
      assert.ok(!init.body.includes(input.policy.sender));
      return handleCapsuleRequest(worker, new Request(url, init));
    },
  });
  const disclosure = await reviewSolanaTransaction({ ...input, transport });
  assert.deepEqual(calls, ["/capsules/attest", "/capsules/review"]);
  const { capsule, opening } = disclosure;
  const { nonce } = capsule.attestation;
  const m = capsule.evidence.manifest;
  const digest = (algo, fields) =>
    createHash(algo).update(JSON.stringify(fields)).digest();
  assert.equal(
    nonce,
    digest("sha256", [
      "qavvi-solana-nonce-v1",
      input.challenge,
      opening,
    ]).toString("hex"),
  );
  const reportData = digest("sha512", [
    "qavvi-solana-tdx-v1",
    nonce,
    m.version,
    m.mode,
    m.model,
    m.issuedAt,
    m.expiresAt,
    m.fingerprint,
    m.signingKey,
    m.kemKey,
    m.signature,
  ]);
  assert.ok(
    input.verifyHardware({
      reportData,
      quote: Buffer.from(capsule.attestation.quote, "base64"),
    }),
  );
  for (const secret of [
    opening,
    input.challenge,
    policy.sender,
    policy.mint,
    Buffer.from(message).toString("base64"),
  ])
    assert.ok(!JSON.stringify(capsule).includes(secret));
  const checked = await inspectSolanaTransaction({ ...input, ...disclosure });
  assert.equal(checked.transfer.amount, "1000000");
  assert.equal(checked.hardwareVerified, true);
  await assert.rejects(
    inspectSolanaTransaction({ ...input, ...disclosure, challenge: hash() }),
    /challenge mismatch/,
  );
  await assert.rejects(reviewSolanaTransfer(input));
  await assert.rejects(transport.manifest());
});

test("no review leaves the app on refusal, timeout, a stale quote, or a different one-time key", async (t) => {
  const { worker, input } = await setup(t);
  let reviews = 0;
  const transport = {
    ...worker,
    review() {
      reviews++;
      throw Error("Unexpected disclosure");
    },
  };
  for (const verifyHardware of [
    () => false,
    () => 1,
    () => {
      throw Error("Unavailable");
    },
  ])
    await assert.rejects(
      reviewSolanaTransaction({ ...input, transport, verifyHardware }),
    );
  const stale = await worker.attestedManifest(hash());
  await assert.rejects(
    reviewSolanaTransaction({
      ...input,
      transport: { ...transport, attestedManifest: () => stale },
    }),
    /challenge mismatch/,
  );
  await assert.rejects(
    reviewSolanaTransaction({
      ...input,
      transport: {
        ...transport,
        async attestedManifest(nonce) {
          const first = await worker.attestedManifest(nonce);
          const second = await worker.attestedManifest(nonce);
          return { manifest: first.manifest, attestation: second.attestation };
        },
      },
    }),
    /attestation failed/,
  );
  await assert.rejects(
    reviewSolanaTransaction({
      ...input,
      transport: { ...transport, attestedManifest: undefined },
    }),
  );
  assert.equal(reviews, 0);
});

test("hardware policy cannot downgrade even with the same pinned identity", async (t) => {
  const { input, seed } = await setup(t);
  const software = await createSolanaWorker({ seed, policy });
  t.after(() => software.close());
  const plain = { ...input, transport: software, verifyHardware: undefined };
  const signed = await reviewSolanaTransaction(plain);
  assert.equal(
    (await verifySolanaCapsule({ ...plain, ...signed })).hardwareVerified,
    false,
  );
  await assert.rejects(
    reviewSolanaTransaction({ ...input, transport: software }),
  );
  await assert.rejects(
    verifySolanaCapsule({ ...input, ...signed }),
    /hardware evidence/,
  );
  await assert.rejects(inspectSolanaTransaction({ ...input, ...signed }));
  const sealed = await reviewSolanaTransaction(input);
  await assert.rejects(
    verifySolanaCapsule({ ...plain, ...sealed }),
    /verifier is required/,
  );
  for (const alter of [
    (c) => delete c.attestation,
    (c) => (c.attestation.nonce = hash()),
    (c) => (c.attestation.quote = "AQ=="),
    (c) => (c.attestation.extra = 1),
    (c) => (c.version = "qavvi-solana-capsule-v1"),
  ]) {
    const capsule = structuredClone(sealed.capsule);
    alter(capsule);
    await assert.rejects(verifySolanaCapsule({ ...input, capsule }));
  }
  let reached = false;
  const stop = () => {
    reached = true;
    throw Error("Too late");
  };
  await assert.rejects(
    checkBeforeSigning({
      ...input,
      ...sealed,
      verifyHardware: () => false,
      confirm: stop,
      consume: stop,
      connection: { getGenesisHash: stop },
    }),
    /attestation failed/,
  );
  assert.equal(reached, false);
});

test("the CLI requires measurements for the hardware profile and rejects software test quotes", async (t) => {
  const { input } = await setup(t);
  const { capsule } = await reviewSolanaTransaction(input);
  const dir = await mkdtemp(join(tmpdir(), "capsule-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "proof.json"), JSON.stringify(capsule));
  await writeFile(
    join(dir, "pins.json"),
    JSON.stringify(
      Object.fromEntries(
        ["mrTd", "rtMr0", "rtMr1", "rtMr2", "rtMr3"].map((k) => [
          k,
          "01".repeat(48),
        ]),
      ),
    ),
  );
  const cli = fileURLToPath(
    new URL("../cli/verify-solana-capsule.mjs", import.meta.url),
  );
  for (const extra of [[], ["--tdx", "pins.json"]]) {
    const result = spawnSync(
      process.execPath,
      [cli, "proof.json", "--pin", input.workerPin, ...extra],
      { cwd: dir, encoding: "utf8" },
    );
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(
      result.stderr,
      extra.length ? /Malformed TDX|Expected an Intel/ : /verifier is required/,
    );
  }
});

test("a wallet-selected policy stays inside a fixed-size TDX request and binds the exact limits", async (t) => {
  const { worker, input } = await setup(t, true);
  const frames = [];
  const transport = capsuleHttpTransport({
    url: "https://test.invalid/capsules",
    fetch: (url, init) => {
      if (url.endsWith("/review")) frames.push(init.body);
      return handleCapsuleRequest(worker, new Request(url, init));
    },
  });
  assert.equal(
    await enrollTdxWalletWorker({
      transport,
      verifyHardware: input.verifyHardware,
    }),
    worker.fingerprint,
  );
  const sealed = await reviewSolanaTransaction({ ...input, transport });
  assert.equal(
    sealed.capsule.evidence.manifest.model,
    "qavvi/solana-tdx-wallet-v1",
  );
  const changed = { ...policy, maxAmount: "1100000000000" };
  await reviewSolanaTransaction({ ...input, policy: changed, transport });
  assert.equal(frames.length, 2);
  assert.equal(frames[0].length, frames[1].length);
  for (const field of [
    policy.recipient,
    policy.sender,
    policy.mint,
    input.challenge,
    sealed.opening,
    JSON.stringify(policy),
    Buffer.from(input.message).toString("base64"),
  ])
    assert.ok(!frames.join("").includes(field));
  assert.equal(
    (await inspectSolanaTransaction({ ...input, ...sealed })).hardwareVerified,
    true,
  );
  await assert.rejects(
    inspectSolanaTransaction({ ...input, ...sealed, policy: changed }),
    /differs/,
  );
  await assert.rejects(transport.review(JSON.parse(frames[0])));
  await assert.rejects(
    verifySolanaCapsule({ ...sealed, workerPin: input.workerPin }),
    /verifier/,
  );
});

test("wallet-policy reviews have no software path or automatic key change", async (t) => {
  const { worker, input } = await setup(t, true);
  await assert.rejects(
    createSolanaWorker({ seed: randomBytes(32), walletPolicy: true }),
  );
  await assert.rejects(
    createSolanaWorker({
      seed: randomBytes(32),
      policy,
      walletPolicy: true,
      attest: () => {},
    }),
  );
  const transport = { ...worker };
  let called = 0;
  transport.review = () => {
    called++;
    throw Error();
  };
  for (const options of [
    { walletPolicy: false },
    { workerPin: hash() },
    { verifyHardware: undefined },
    { verifyHardware: () => false },
  ])
    await assert.rejects(
      reviewSolanaTransaction({ ...input, transport, ...options }),
    );
  assert.equal(called, 0);
  const old = await worker.attestedManifest(hash());
  await assert.rejects(
    enrollTdxWalletWorker({
      transport: { attestedManifest: () => old },
      verifyHardware: input.verifyHardware,
    }),
    /challenge mismatch/,
  );
  await assert.rejects(
    enrollTdxWalletWorker({ transport, verifyHardware: () => false }),
    /attestation failed/,
  );
  await assert.rejects(
    enrollTdxWalletWorker({ transport, verifyHardware: undefined }),
    /verifier/,
  );
  const pinned = await setup(t);
  await assert.rejects(
    enrollTdxWalletWorker(pinned.input),
    /Unexpected Capsule worker/,
  );
});
