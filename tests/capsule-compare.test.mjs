import test from "node:test";
import assert from "node:assert/strict";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import {
  createTransferMessage,
  createTokenTransferMessage,
  createSwapMessage,
  associatedTokenAddress,
} from "qavvi-agent-kit/solana";
import { compareSolanaMessage } from "../src/capsules/compare.js";

// Offline fixtures independently signed with @solana/web3.js 1.99.0
// SystemProgram.transfer, TransactionMessage and VersionedTransaction.
const signed = {
  legacy:
    "ATPrHRUZJeuaMgZKMdx9gD4vVC0ohVN32YmEEiMpaGyJksUol8Z54x+2JIugMax6WvW08AFml0r8XxWESGPxkgsBAAED6kpsY+KcUgq+9VB7Ey7F+ZVHdq6+vnuSQh7qaRRG0iwICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkBAgIAAQwCAAAAewAAAAAAAAA=",
  v0: "ATUyrAzVu4y+eL0aEkBKUAClhmjDiesm+XQB0rwD/IKX+JFe6O68iXgb7+4RHiG9p+55X9WR50YEm5hnWw/G2QiAAQABA+pKbGPinFIKvvVQexMuxfmVR3auvr57kkIe6mkURtIsCAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJAQICAAEMAgAAAHsAAAAAAAAAAA==",
};
const sender = "GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB";
const recipient = "YMN9Qj5jPNp7j14VPcML1B6xGgcPWVZUGLFU3Mnyfaf";
const recentBlockhash = "cGfHiC6Kgg3FpFZvgwGcswsCRtp4aBP2fzuXRQPizuN";
const genesisHash = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const policy = { sender, recipient, genesisHash, maxLamports: "150" };
const sol = (patch = {}) =>
  createTransferMessage({
    sender,
    recipient,
    recentBlockhash,
    lamports: "123",
    ...patch,
  });
const message = sol();
const other = bs58.encode(Buffer.alloc(32, 10));
const unsigned = (bytes) =>
  Buffer.concat([Buffer.of(1), Buffer.alloc(64), bytes]);
const tx = (candidate, opts = {}) =>
  compareSolanaMessage({
    message,
    policy,
    candidate,
    format: "transaction",
    ...opts,
  });
const compare = (candidate) =>
  compareSolanaMessage({ message, policy, candidate });
function differences(result) {
  assert.equal(result.matches, false);
  assert.ok(result.changes.length > 0);
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.changes));
  assert.ok(
    result.changes.every(
      (c) =>
        Object.isFrozen(c) &&
        typeof c.before === "string" &&
        typeof c.after === "string",
    ),
  );
  return Object.fromEntries(
    result.changes.map((c) => [c.field, [c.before, c.after]]),
  );
}

for (const format of ["legacy", "v0"]) {
  test(
    format +
      " exact serialized bytes, unsigned wire and real web3.js signature",
    () => {
      const original = sol({ format });
      const wire = Buffer.from(signed[format], "base64");
      const view = Buffer.concat([Buffer.of(9), wire, Buffer.of(3)]).subarray(
        1,
        -1,
      );
      assert.deepEqual(tx(view, { message: original }), {
        matches: true,
        signature: "verified",
        changes: [],
      });
      assert.deepEqual(tx(unsigned(original), { message: original }), {
        matches: true,
        signature: "unsigned",
        changes: [],
      });
      assert.deepEqual(
        compareSolanaMessage({
          message: original,
          policy,
          candidate: view.subarray(65),
        }),
        { matches: true, signature: "absent", changes: [] },
      );
      // A valid signature on a different message does not imply a match.
      const altered = tx(wire, { message: sol({ format, lamports: "124" }) });
      assert.equal(altered.signature, "verified");
      assert.deepEqual(differences(altered), {
        "Amount (lamports)": ["124", "123"],
      });
      for (const position of [1, 32, 64, wire.length - 4]) {
        assert.throws(
          () =>
            tx(wire.with(position, wire[position] ^ 1), { message: original }),
          /signature/,
        );
      }
    },
  );
}

test("diagnose a changed SOL transfer even above the reviewed amount cap", () => {
  const candidate = sol({
    sender: other,
    recipient: sender,
    recentBlockhash: recipient,
    lamports: "18446744073709551615",
    format: "v0",
  });
  assert.deepEqual(differences(compare(candidate)), {
    Sender: [sender, other],
    Recipient: [recipient, sender],
    "Amount (lamports)": ["123", "18446744073709551615"],
    "Message format": ["legacy", "v0"],
    "Recent blockhash": [recentBlockhash, recipient],
  });
  assert.deepEqual(differences(compare(sol({ lamports: "124" }))), {
    "Amount (lamports)": ["123", "124"],
  });
  for (let i = 0; i < message.length; i++) {
    const altered = message.with(i, message[i] ^ 1);
    assert.equal(compare(altered).matches, false, "changed byte " + i);
  }
});

test("never use a malformed or out-of-policy original as a trusted reference", () => {
  for (const original of [
    message.with(0, 0),
    sol({ recipient: other }),
    sol({ lamports: "151" }),
  ])
    assert.throws(() =>
      compareSolanaMessage({ message: original, policy, candidate: original }),
    );
  for (const candidate of [
    "",
    null,
    [],
    {},
    new Uint8Array(),
    new Uint8Array(1168),
  ])
    assert.throws(() => compare(candidate));
  assert.throws(() => tx(message, { format: "wire" }));
  assert.throws(() =>
    compareSolanaMessage({
      message,
      policy: {
        ...policy,
        get maxLamports() {
          return "150";
        },
      },
      candidate: message,
    }),
  );
});

test("reject noncanonical signature count, malformed encoding, truncation and trailing bytes", () => {
  const wire = unsigned(message);
  for (let size = 0; size < wire.length; size++)
    assert.throws(() => tx(wire.subarray(0, size)));
  const malformed = [
    wire.with(0, 0),
    wire.with(0, 2),
    wire.with(65, 2),
    wire.with(66, 1),
    wire.with(67, 3),
    Buffer.concat([Buffer.of(129, 0), wire.subarray(1)]),
    Buffer.concat([wire, Buffer.of(0)]),
    new Uint8Array(1233),
    unsigned(message.with(0, 129)),
    unsigned(message.with(133, 3)),
    unsigned(message.with(135, 3)),
    unsigned(
      Buffer.concat([
        message.subarray(0, 3),
        Buffer.of(131, 0),
        message.subarray(4),
      ]),
    ),
    unsigned(sol({ format: "v0" }).with(-1, 1)),
    unsigned(
      Buffer.concat([sol({ format: "v0" }).with(-1, 1), Buffer.alloc(34)]),
    ),
    wire.with(64, 1),
  ];
  for (const malformedWire of malformed) assert.throws(() => tx(malformedWire));
  const otherSeed = Buffer.alloc(32, 21);
  const wrong = Buffer.concat([
    Buffer.of(1),
    ed25519.sign(message, otherSeed),
    message,
  ]);
  assert.throws(() => tx(wrong), /signature/);
});

test("a different payer can sign its own transaction but cannot match the original", () => {
  const seed = Buffer.alloc(32, 4);
  const actual = bs58.encode(ed25519.getPublicKey(seed));
  const replacement = sol({ sender: actual });
  const wire = unsigned(replacement);
  wire.set(ed25519.sign(replacement, seed), 1);
  const result = tx(wire);
  assert.equal(result.signature, "verified");
  assert.deepEqual(differences(result), { Sender: [sender, actual] });
  wire.set(message, 65);
  assert.throws(() => tx(wire), /signature/);
});

test("extra instructions and unsupported layouts always give a generic mismatch", () => {
  const twice = Buffer.concat([message.with(132, 2), message.subarray(133)]);
  const changed = tx(unsigned(twice));
  assert.deepEqual(differences(changed).Instructions, ["1", "2"]);
  const withLookup = Buffer.concat([
    sol({ format: "v0" }).with(-1, 1),
    Buffer.alloc(32, 42),
    Buffer.of(1, 0, 0),
  ]);
  const extra = Buffer.concat([
    message.with(132, 2),
    Buffer.of(2, 0, 128, 1),
    Buffer.alloc(128),
  ]);
  for (const invalid of [
    changed,
    tx(unsigned(extra)),
    tx(unsigned(withLookup)),
    compare(message.subarray(0, 8)),
    compare(message.with(138, 3)),
    compare(message.with(2, 2)),
    compare(message.with(95, 1)),
  ]) {
    const fields = differences(invalid);
    assert.match(fields["Message bytes"][1], /do not sign/i);
    assert.ok(!Object.hasOwn(fields, "Amount (lamports)"));
  }
});

const inputMint = "So11111111111111111111111111111111111111112";
const outputMint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
test("SPL changes use token account addresses rather than guessing wallet ownership", () => {
  const policy = {
    kind: "spl-transfer",
    sender,
    recipient,
    genesisHash,
    mint: outputMint,
    decimals: 6,
    maxAmount: "500",
  };
  const transfer = (patch = {}) =>
    createTokenTransferMessage({
      ...policy,
      recentBlockhash,
      amount: "100",
      ...patch,
    });
  const message = transfer();
  assert.deepEqual(
    differences(
      compareSolanaMessage({
        message,
        policy,
        candidate: transfer({ recipient: other, amount: "999" }),
      }),
    ),
    {
      "Destination account": [
        associatedTokenAddress(recipient, outputMint),
        associatedTokenAddress(other, outputMint),
      ],
      "Amount (base units)": ["100", "999"],
    },
  );
  const candidate = transfer({ mint: inputMint, decimals: 9 });
  const changes = differences(tx(unsigned(candidate), { message, policy }));
  assert.deepEqual(changes.Mint, [outputMint, inputMint]);
  assert.deepEqual(changes["Mint decimals"], ["6", "9"]);
  assert.deepEqual(changes["Source account"], [
    associatedTokenAddress(sender, outputMint),
    associatedTokenAddress(sender, inputMint),
  ]);
  assert.ok(!Object.hasOwn(changes, "Recipient"));
  assert.throws(() => tx(unsigned(candidate), { message: candidate, policy }));
  const reordered = message.slice();
  // Swap static writable keys and their references. The same instruction is
  // still not byte-identical to the reviewed message.
  reordered.set(message.subarray(68, 100), 36);
  reordered.set(message.subarray(36, 68), 68);
  const ix = 4 + 5 * 32 + 32;
  reordered[ix + 3] = 2;
  reordered[ix + 5] = 1;
  assert.equal(
    compareSolanaMessage({ message: reordered, policy, candidate: reordered })
      .matches,
    true,
  );
  assert.ok(
    differences(
      compareSolanaMessage({ message, policy, candidate: reordered }),
    )["Message bytes"],
  );
});

test("swap comparisons distinguish exact input, output floor, pool and direction", () => {
  const policy = {
    kind: "raydium-swap",
    genesisHash,
    sender,
    pool: "47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4",
    ammConfig: "BgxH5ifebqHDuiADWKhLjXGP5hWZeZLoCdmeWJLkRqLP",
    inputMint,
    outputMint,
    inputDecimals: 9,
    outputDecimals: 6,
    maxAmountIn: "10000000",
    minAmountOut: "10000",
  };
  const swap = (patch = {}) =>
    createSwapMessage({
      ...policy,
      recentBlockhash,
      format: "v0",
      amountIn: "1000000",
      minimumAmountOut: "10000",
      ...patch,
    });
  const message = swap();
  const result = (candidate) => tx(unsigned(candidate), { message, policy });
  assert.equal(result(message).matches, true);
  const candidate = swap({ amountIn: "1000001", minimumAmountOut: "1" });
  assert.deepEqual(differences(result(candidate)), {
    "Input amount (base units)": ["1000000", "1000001"],
    "Minimum output (base units)": ["10000", "1"],
  });
  assert.throws(() => tx(unsigned(candidate), { message: candidate, policy }));
  const reversed = differences(
    result(swap({ inputMint: outputMint, outputMint: inputMint })),
  );
  assert.deepEqual(reversed["Input mint"], [inputMint, outputMint]);
  assert.deepEqual(reversed["Output mint"], [outputMint, inputMint]);
  assert.deepEqual(
    reversed["Input vault"],
    reversed["Output vault"].toReversed(),
  );
  const changed = message.slice();
  changed.set(bs58.decode(other), 37);
  assert.deepEqual(differences(result(changed)), {
    Pool: [policy.pool, other],
  });
});
