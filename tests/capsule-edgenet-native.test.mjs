import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { sealRequest } from "../shared/sealed.js";
import {
  createSolanaWorker,
  enrollTdxWalletWorker,
  createTransferMessage,
} from "../src/capsules/solana.js";
import {
  capsuleHttpTransport,
  handleCapsuleRequest,
} from "../src/capsules/http.js";
import {
  buildEdgenetTransfer,
  edgenetGenesis,
} from "../src/capsules/edgenet.js";
import {
  reviewEdgenetTransfer,
  verifyEdgenetTransfer,
} from "../src/capsules/edgenet-review.js";
import {
  createNativeEdgenetWorker,
  reviewNativeEdgenetTransfer,
  verifyNativeEdgenetTransfer,
} from "../src/capsules/edgenet-native.js";

const version = "qavvi.edgenet.v2.system-transfer.review.v2";
const sender = "29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2";
const recipient = "3JF3sEqM796hk5WFqA6EtmEwJQ9quALszsfJyvXNQKy3";
const blockhash = "4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4";
const build = (lamports = "900") =>
  buildEdgenetTransfer({ sender, recipient, blockhash, lamports });
const limits = () => ({
  sender,
  recipient,
  genesisHash: edgenetGenesis,
  maxLamports: "1000",
});
const hex = () => randomBytes(32).toString("hex");
const encode = (bytes) => Buffer.from(bytes).toString("base64");
const digest = (record) =>
  createHash("sha256").update(JSON.stringify(record)).digest("hex");

async function fixture(t, factory = createNativeEdgenetWorker) {
  // Only the CPU quote is simulated. The real sealed protocol and signed
  // bindings are checked in both directions. No network or wallet is used.
  const seed = randomBytes(32);
  const transport = await factory({
    seed,
    walletPolicy: true,
    attest: (data) => data,
  });
  seed.fill(0);
  t.after(() => transport.close());
  const nonce = hex();
  let spent = false;
  const calls = [];
  return {
    calls,
    message: build(),
    policy: limits(),
    workerPin: transport.fingerprint,
    transport,
    verifyHardware: ({ quote, reportData }) =>
      Buffer.from(quote).equals(reportData),
    store: {
      issue: () => nonce,
      consume(value, expiresAt) {
        assert.equal(value, nonce);
        assert.ok(expiresAt > Date.now());
        if (spent) return false;
        spent = true;
        return true;
      },
    },
    connection: {
      getGenesisHash: () => edgenetGenesis,
      isBlockhashValid(hash, options) {
        assert.equal(hash, blockhash);
        assert.equal(options.commitment, "confirmed");
        calls.push(options.minContextSlot);
        return { value: true, context: { slot: 42 } };
      },
    },
  };
}

function binding(purpose, { version, nonce, opening, policy, message }) {
  return digest([
    purpose,
    version,
    nonce,
    opening,
    policy.genesisHash,
    policy.sender,
    policy.recipient,
    policy.maxLamports,
    message,
  ]);
}

test("native v2 worker and wallet bind every byte and limit through the padded relay", async (t) => {
  const input = await fixture(t);
  const frames = [];
  const transport = capsuleHttpTransport({
    url: "https://test.invalid/capsules",
    fetch(url, init) {
      frames.push(JSON.parse(init.body));
      return handleCapsuleRequest(input.transport, new Request(url, init));
    },
  });
  const pin = await enrollTdxWalletWorker({
    transport,
    verifyHardware: input.verifyHardware,
  });
  assert.equal(pin, input.workerPin);
  frames.length = 0;
  const { review, evidence } = JSON.parse(
    JSON.stringify(
      await reviewNativeEdgenetTransfer({
        ...input,
        transport,
        store: {
          issue: async () => input.store.issue(),
          consume: async (...args) => input.store.consume(...args),
        },
      }),
    ),
  );
  assert.deepEqual(input.calls, [1, 42]);
  assert.equal(review.version, version);
  assert.equal(evidence.scope, "system-transfer-v2-native");
  assert.equal(evidence.workerPin, pin);
  assert.equal(evidence.hardwareVerified, true);
  assert.deepEqual(
    await verifyNativeEdgenetTransfer({ ...input, review }),
    evidence,
  );
  const record = {
    ...review,
    policy: input.policy,
    message: encode(input.message),
  };
  const [challenge, envelope] = frames;
  assert.equal(challenge.nonce, binding("tdx-challenge", record));
  assert.equal(
    review.capsule.binding.commitment,
    binding("commitment", record),
  );
  assert.equal(
    Buffer.from(envelope.request.ciphertext, "base64").length,
    6144 + 16,
  );
  for (const privateValue of [
    version,
    sender,
    recipient,
    blockhash,
    record.message,
    review.nonce,
    review.opening,
  ]) {
    assert.ok(!JSON.stringify(frames).includes(privateValue));
    assert.ok(!JSON.stringify(evidence).includes(privateValue));
  }
  await assert.rejects(input.transport.review(envelope));
  await assert.rejects(reviewNativeEdgenetTransfer(input), /already used/);
  const verify = (changes) =>
    verifyNativeEdgenetTransfer({ ...input, review, ...changes });
  const changed = build();
  changed[8] ^= 1;
  for (const parameter of [
    { message: changed },
    { message: build("901") },
    { policy: { ...limits(), maxLamports: "1001" } },
    { review: { ...review, nonce: hex() } },
    { review: { ...review, opening: hex() } },
    {
      review: {
        ...review,
        version: "qavvi.edgenet.v2.system-transfer.review.v1",
      },
    },
    { verifyHardware: undefined },
    { verifyHardware: () => false },
    { workerPin: hex() },
  ])
    await assert.rejects(verify(parameter));
  const forged = structuredClone(review);
  forged.capsule.binding.commitment = hex();
  await assert.rejects(verify({ review: forged }));
});

// Seal messages directly to the guest, bypassing the client inspector. Each
// malformed message gets its own matching attestation challenge, so success
// cannot depend on detecting a stale challenge or a ciphertext mismatch.
async function submit(worker, changes, otherChallenge) {
  const payload = {
    version,
    nonce: hex(),
    opening: hex(),
    policy: limits(),
    message: encode(build()),
    ...changes,
    padding: "",
  };
  payload.padding = " ".repeat(
    6144 - Buffer.byteLength(JSON.stringify(payload)),
  );
  const challenge = otherChallenge ?? binding("tdx-challenge", payload);
  const { manifest } = await worker.attestedManifest(challenge);
  const { request } = await sealRequest(manifest, worker.fingerprint, payload);
  return worker.review({ manifest, request });
}

test("guest independently parses native framing, permissions, instruction, amount and wallet policy", async (t) => {
  const { transport } = await fixture(t);
  await assert.rejects(transport.manifest(), /hardware/);
  assert.ok((await submit(transport)).binding.signature);
  for (const index of [
    0, 1, 2, 3, 4, 7, 40, 41, 42, 74, 106, 138, 145, 146, 147, 148, 150, 151,
    152, 155,
  ]) {
    const bytes = build();
    bytes[index] ^= 1;
    await assert.rejects(submit(transport, { message: encode(bytes) }));
  }
  const projection = createTransferMessage({
    sender,
    recipient,
    recentBlockhash: blockhash,
    lamports: "900",
    format: "v0",
  });
  for (const change of [
    { message: encode(projection) },
    { message: encode(build().slice(1)) },
    { message: encode([...build(), 0]) },
    { message: encode(build("1001")) },
    { message: encode(build().fill(0, 8, 40)) },
    { message: encode(build().fill(0, 156)) },
    { version: "qavvi.edgenet.v2.system-transfer.review.v1" },
    { policy: { ...limits(), genesisHash: blockhash } },
    { policy: { ...limits(), maxLamports: 1000 } },
    { policy: { ...limits(), unexpected: true } },
    { extra: "unexpected" },
    { nonce: "short" },
    { opening: "short" },
  ])
    await assert.rejects(submit(transport, change));
  await assert.rejects(submit(transport, {}, hex()), /challenge mismatch/);
});

test("projected v1 and native v2 guests and proof formats cannot substitute for each other", async (t) => {
  const native = await fixture(t);
  const legacy = await fixture(t, createSolanaWorker);
  await assert.rejects(reviewNativeEdgenetTransfer(legacy));
  await assert.rejects(reviewEdgenetTransfer(native));
  const projected = await reviewEdgenetTransfer(legacy);
  const reviewed = await reviewNativeEdgenetTransfer(native);
  await assert.rejects(
    verifyNativeEdgenetTransfer({
      ...legacy,
      review: { ...projected.review, version },
    }),
  );
  await assert.rejects(
    verifyEdgenetTransfer({
      ...native,
      review: { ...reviewed.review, version: projected.review.version },
    }),
  );
});

test("no plaintext or request goes to a substituted worker or on failed attestation", async (t) => {
  const input = await fixture(t);
  let sent = false;
  const transport = {
    ...input.transport,
    review() {
      sent = true;
      throw Error();
    },
  };
  for (const change of [
    { workerPin: hex() },
    { verifyHardware: undefined },
    { verifyHardware: () => false },
    { verifyHardware: () => "true" },
    {
      transport: {
        ...transport,
        attestedManifest: () => input.transport.attestedManifest(hex()),
      },
    },
  ])
    await assert.rejects(
      reviewNativeEdgenetTransfer({ ...input, transport, ...change }),
    );
  assert.equal(sent, false);
  await assert.rejects(
    createNativeEdgenetWorker({ seed: randomBytes(32), walletPolicy: true }),
  );
  await assert.rejects(
    createNativeEdgenetWorker({
      seed: randomBytes(32),
      walletPolicy: false,
      attest: (x) => x,
    }),
  );
});

test("native client rejects expired or stale blockhashes, edits during review and missing challenge consumption", async (t) => {
  const input = await fixture(t);
  const network = (changed) =>
    reviewNativeEdgenetTransfer({
      ...input,
      connection: { ...input.connection, ...changed },
    });
  await assert.rejects(
    network({ getGenesisHash: () => blockhash }),
    /Wrong Solana cluster/,
  );
  for (const late of [
    { value: true, context: { slot: 41 } },
    { value: false, context: { slot: 42 } },
    { value: true },
  ]) {
    await assert.rejects(
      network({
        isBlockhashValid(hash, options) {
          return options.minContextSlot === 1
            ? input.connection.isBlockhashValid(hash, options)
            : late;
        },
      }),
      /Expired Edgenet/,
    );
  }
  await assert.rejects(
    reviewNativeEdgenetTransfer({
      ...input,
      store: { ...input.store, consume: async () => 1 },
    }),
    /already used/,
  );
  const pending = reviewNativeEdgenetTransfer(input);
  input.message[8] ^= 1;
  await assert.rejects(pending, /inputs changed/);
});
