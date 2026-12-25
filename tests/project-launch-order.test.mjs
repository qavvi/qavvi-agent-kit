import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { pda } from "../src/capsules/wire.js";
import { checkLaunchBinding } from "../src/project-launch.mjs";
import { verifyProjectRecord } from "../src/project-record.mjs";

const {
  rows: [source],
} = JSON.parse(
  readFileSync(
    new URL("./fixtures/project-launch.json", import.meta.url),
    "utf8",
  ),
);
const { payload, fingerprint } = verifyProjectRecord(source.record);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Reuse the signed legacy fixture's exact layout. Only the transaction signers
// and values derived from their public keys need replacing for fresh signatures.
function launch(t) {
  const owner = ed25519.keygen();
  let token = ed25519.keygen();
  // Keep the embedded metadata URI the same byte length as the original.
  while (bs58.encode(token.publicKey).length !== payload.mint.length) {
    token.secretKey.fill(0);
    token = ed25519.keygen();
  }
  t.after(() => {
    owner.secretKey.fill(0);
    token.secretKey.fill(0);
  });
  const wallet = bs58.encode(owner.publicKey);
  const mint = bs58.encode(token.publicKey);
  const metadata = [
    "qavvi.launchpad.metadata.v1",
    mint,
    wallet,
    payload.name,
    payload.symbol,
    payload.description,
    payload.website,
    wallet,
    payload.imageHash,
    fingerprint,
  ];
  const uri = `https://qavvi.xyz/api/launchpad/v1/metadata/${mint}/${digest(JSON.stringify(metadata))}`;
  const { execution } = source.proof;
  const wire = Buffer.from(execution.transaction[0], "base64");
  const message = wire.subarray(1 + 2 * 64);
  assert.deepEqual([...message.subarray(0, 4)], [2, 0, 9, 17]);
  const blockhash = 4 + 32 * message[3];
  const key = (i) => message.subarray(4 + 32 * i, 4 + 32 * (i + 1));
  // Skip blockhash, instruction count, compute limit, then create program ID.
  const count = blockhash + 32 + 1 + 8 + 1;
  assert.equal(message[count], 16);
  const accounts = message.subarray(count + 1, count + 17);
  const createKey = (i) => key(accounts[i]);
  const derive = (program, seeds) =>
    bs58.decode(pda(seeds, bs58.encode(program)));
  const holding = (parent) =>
    derive(createKey(8), [parent, createKey(7), token.publicKey]);
  key(0).set(owner.publicKey);
  key(1).set(token.publicKey);
  createKey(2).set(
    derive(createKey(15), [Buffer.from("bonding-curve"), token.publicKey]),
  );
  createKey(3).set(holding(createKey(2)));
  createKey(12).set(
    derive(createKey(9), [Buffer.from("mayhem-state"), token.publicKey]),
  );
  createKey(13).set(holding(createKey(11)));
  const at = message.indexOf(payload.uri);
  assert.ok(at > count);
  message.write(uri, at);
  message.set(owner.publicKey, at + uri.length);

  function signed() {
    const first = ed25519.sign(message, owner.secretKey);
    const second = ed25519.sign(message, token.secretKey);
    wire.set(first, 1);
    wire.set(second, 65);
    const terms = {
      ...payload,
      mint,
      wallet,
      treasury: wallet,
      uri,
      messageHash: digest(message),
    };
    const proof = {
      signature: bs58.encode(first),
      execution: {
        ...execution,
        transaction: [wire.toString("base64"), "base64"],
      },
    };
    return [terms, fingerprint, proof];
  }
  assert.equal(checkLaunchBinding(...signed()).signedTransactionVerified, true);
  return { message, blockhash, accounts, key, signed };
}

test("a freshly signed launch still requires a nonzero recent blockhash", (t) => {
  const { message, blockhash, signed } = launch(t);
  message.fill(0, blockhash, blockhash + 32);
  const args = signed();
  assert.throws(() => checkLaunchBinding(...args), /Launch transaction/);
});

test("a launch requires canonical account order even when the instructions resolve to the same keys", (t) => {
  const { accounts, key, signed } = launch(t);
  const resolve = () => Array.from(accounts, (i) => bs58.encode(key(i)));
  const before = resolve();
  // Swap the curve and its token account, both writable unsigned accounts.
  const [a, b] = [accounts[2], accounts[3]];
  const saved = Buffer.from(key(a));
  key(a).set(key(b));
  key(b).set(saved);
  [accounts[2], accounts[3]] = [b, a];
  assert.deepEqual(resolve(), before);
  const args = signed();
  assert.throws(() => checkLaunchBinding(...args), /Launch transaction/);
});
