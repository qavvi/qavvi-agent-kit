import test from "node:test";
import assert from "node:assert/strict";
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  verify,
} from "node:crypto";
import bs58 from "bs58";
import {
  createDemoBatchInclusion,
  makeSet,
  parityMatrix,
} from "../scripts/finality-fec.mjs";
import {
  inspectDataShred,
  verifyTransactionInclusion,
} from "../src/capsules/finality-inclusion.js";

// Source for these public ledger bytes and signatures, Firedancer's shred
// capture at slot 385970984, set 384. Archive SHA-256
// 266997ad2688245ae2d062f7ea148af0a8962eb1c37400c6a765ee329c8e6778
// https://github.com/firedancer-io/firedancer/blob/c1c84d9128907024a4fa3554debe7f1c72121029/src/disco/shred/fixtures/chained_resigned-FT9QgTVo375TgDAQusTgpsfXqTosCJLfrBpoVdcbnhtS.ar
// Positions 0, 4, 16 and 23 are absent in this set. The last three have
// empty payloads. The entry batch was recovered from parity position 0
// using Firedancer's published constants. FEC set 416 carries the root.
const component = Buffer.from(
  "CgAAAAAAAAChjAAAAAAAACasLWV2jBahtQKCv3zHUYWwt3g+bpejldgylc0Sz0YKAQAAAAAAAAAByt8k" +
    "KUNzlEB1WtaFZi8wQUkUswSevzI9wgHh8cV326u3uLMlVZECSJHekWKGfbiKa9SIVbsCUrhFPniRpOWu" +
    "DgEAAQMMRfyTu3DXYdrg3Y4laSIT9S6Ujbi9o25637BzKxgPOwxF/JOXbFoAM0Ab4ssCUgXkDIApPxG9" +
    "AgBaxRrgO7M/B2FIHTV0dLt8TXYk69O9s9g1XnPREEP8DaNTgAAAAADNszBoEfidKFQWUcnugKvqHdHi" +
    "pwP5LQHTJj0yayumcAECAgEAlAEOAAAABHMBFwAAAAAfAR8BHgEdARwBGwEaARkBGAEXARYBFQEUARMB" +
    "EgERARABDwEOAQ0BDAELAQoBCQUIAQcBBgEFAQQBAwECAQHryddO9qE9eqKw/Uaogu9Apnw8lIhYx+3r" +
    "KZtCrvPp1AF3CIJpAAAAAP49FxPkaj4sl2jng0rVr9bNkcy2S0OhMOz8ioSXLUC5g2cAAAAAAAD+hTLD" +
    "ZzIzFqwIgU/TsMlmSwaC3mFhIA5/qdSZR+MZKQAAAAAAAAAAJPQAAAAAAAAc3JQWMxEr0WtbPSbdXYYw" +
    "uSGLDjYkb6MZ25N4InCvgQAAAAAAAAAAJPQAAAAAAADmW8QgaHYD5kvsLhqfsCwymCntFB+Z5JykqKuN" +
    "nMB+IQAAAAAAAAAAJPQAAAAAAAC7UXKO6Te9/4pO4FuE9AdQ6XvPurcSxldWmLepWh/iZgAAAAAAAAAA" +
    "JPQAAAAAAACGV2QwLCPyp0RBazXB4yHz72eiU2kzRDJwjgE3+gbR0AAAAAAAAAAAJPQAAAAAAADYHsBV" +
    "FjQW+jc5ai5/4T5r41j1I+L6MikaD7ps2Czl/AAAAAAAAAAAJPQAAAAAAADmL2V8vud33pkyAj8ZNNy+" +
    "2k/e6CAfws6WE8BU0w+i2QAAAAAAAAAAJPQAAAAAAADSE+9wz0+Wonl9WCIzmvZVcPqv0q4QlDvip6kV" +
    "uBp/MQAAAAAAAAAAJPQAAAAAAADk2bFTsaobrnT07c8q3EnK9u8zss6ClzoMmwy7tY9kYAAAAAAAAAAA",
  "base64",
);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const previous = Buffer.from(
  "a910046bf7de95861a2ce8cfc0a66093ba160f17cf0fe3273ad9a0ef1b97eb79",
  "hex",
);
const root = Buffer.from(
  "c2082778594aa34f1b6be3a7a7579c88c87676a7cbb8fe3b6d4274b0137bd952",
  "hex",
);
const leaderSignature = Buffer.from(
  "7234b621a52d45139f40734bf94d11e1ffa973fa35ce9b44eb458dedc59a3863" +
    "89c37bd4d9ab064dfbb31aefdd5c1a00766425954a623f420435eab7753fd102",
  "hex",
);
const ed25519 = (bytes) =>
  createPublicKey({
    key: {
      kty: "OKP",
      crv: "Ed25519",
      x: Buffer.from(bytes).toString("base64url"),
    },
    format: "jwk",
  });

const leader = ed25519(
  bs58.decode("FT9QgTVo375TgDAQusTgpsfXqTosCJLfrBpoVdcbnhtS"),
);

test("fixture parity matrix matches Firedancer's published 32 by 32 matrix", () => {
  // SHA-256 over bytes [1536, 2560) of the following 2,560-byte file.
  // https://github.com/firedancer-io/firedancer/blob/c1c84d9128907024a4fa3554debe7f1c72121029/src/ballet/reedsol/constants/generic_constants.bin
  assert.equal(
    sha(Buffer.concat(parityMatrix())),
    "e437cb10b16444c74497dca6acbc5775b66df8d34a3336cd642fdaffcf38626c",
  );
});

test("independent writer reproduces the signed root and 28 observed data shreds from Firedancer", () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const set = makeSet(
    component,
    385970984n,
    27350,
    384,
    previous,
    false,
    privateKey,
    52,
  );
  assert.deepEqual(set.root, root);
  assert.equal(verify(null, set.root, leader, leaderSignature), true);
  const observed = [];
  for (const [index, encoded] of set.data.entries()) {
    if ([0, 4, 16, 23].includes(index)) continue;
    const bytes = Buffer.from(encoded, "base64");
    bytes.set(leaderSignature);
    observed.push(bytes);
    const parsed = inspectDataShred(bytes);
    assert.equal(parsed.fecRoot, bs58.encode(root));
    assert.equal(parsed.slot, "385970984");
    assert.equal(parsed.index, index + 384);
    assert.equal(parsed.shredVersion, 27350);
  }
  // Digest of the actual 28 captured data packets in ascending index order.
  assert.equal(observed.length, 28);
  assert.equal(
    sha(Buffer.concat(observed)),
    "83abce9aa69709276b7a11934be3e7c8f97a6382d263cc70de4ddb6d2895ec87",
  );
});

test("the parser locates an authentic signed transaction inside a captured batch under a synthetic outer root", () => {
  // The upstream archive contains only a few sets of this slot. Wrap the
  // 10-entry batch in a new synthetic commitment to exercise the full parser.
  const wire = component.subarray(56, 408);
  assert.equal(
    verify(
      null,
      wire.subarray(65),
      ed25519(wire.subarray(69, 101)),
      wire.subarray(1, 65),
    ),
    true,
  );
  const { proof, blockId } = createDemoBatchInclusion(component, "1250", 4242);
  const target = { slot: "1250", blockId, shredVersion: 4242 };
  const result = verifyTransactionInclusion(proof, target, wire);
  assert.equal(
    result.transactionDigest,
    "84033b873915c4ea93bad6c1dedbe691bb3bd8f5820c6c2ae653f524c53a771c",
  );
  assert.equal(result.firstShredIndex, 32);
  assert.equal(result.entryIndex, 0);
  assert.equal(result.transactionIndex, 0);
  assert.equal(result.transactionInclusionVerified, true);
  assert.equal(result.executionVerified, false);
  assert.throws(() =>
    verifyTransactionInclusion(proof, target, wire.subarray(0, -1)),
  );
});

test("Firedancer's chained-resigned data shred verifies under the recorded producer key", () => {
  // Same archive, first data packet of set 448 with its zero padding restored.
  const packet = Buffer.concat([
    Buffer.from(
      "hET/JJrOqIMvZoZE7DPr0MRdFTRFeb2ukMXrzYb9HmVQxZ7W1If7d3n7f6ZJR12rojp9jbhsl3e675CC" +
        "PR83CrYocwEXAAAAAMABAADWasABAAABAD/AAAIAAAAAAAAAJPQAAAAAAAAMec28YHjM6kH+4nsBABm0" +
        "O38Yh3G9CRhMEtnR4I2TrgAAAAAAAAAAJPQAAAAAAADe2tnirW29GGnENjsctYAnPfdXmf3/LGS2pQmt" +
        "rijlhwAAAAAAAAAA",
      "base64",
    ),
    Buffer.alloc(987 - 192),
    Buffer.from(
      "dmWyiYhHHxK4IA1uKS75UFTprwNbfzf9OYgizrJT/If1xwIMKJcXQ10lRcXgr2BXwOIkcoL2v1ZHF3aG" +
        "O0I9zIiQKWxgnEE75CYaIbjY0CvZ2yA/+ZGf/2JPRxxna121VHBoDWij2mA5bw0i7sVuU2fji0PFxAME" +
        "WH3rMTW/dTQ8oQBkZQ2jCH5TnZ41sm6ZiLS82H55xCMZvpEY4fT/BVQcCR7l+DYhpiDa7Prr9165B7Xy" +
        "9uwpyAkM5xCkcIcI3ay5CPE9/8DJ566s2cF0GL4SPO1j3+EK",
      "base64",
    ),
  ]);
  assert.equal(
    sha(packet),
    "71d51d88ee963900067547e6ad2aa5ecfc333e137c5f39eb1479fd56515021bd",
  );
  assert.equal(packet[64], 0xb6);
  const { index, fecRoot } = inspectDataShred(packet);
  assert.equal(index, 448);
  assert.equal(
    verify(null, bs58.decode(fecRoot), leader, packet.subarray(0, 64)),
    true,
  );
});
