#!/usr/bin/env node
// Hardware-only integration test. There is no configurable RPC, mainnet
// switch, software fallback, automatic confirmation or submission retry.
import {
  constants,
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { randomBytes } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { devnetRpc, genesis } from "../src/capsules/devnet-rpc.js";
import { runDevnet } from "../src/capsules/devnet-run.js";
import { capsuleHttpTransport } from "../src/capsules/http.js";
import { createTdxVerifier } from "../src/capsules/tdx.js";
import { verifyDevnetSettlement } from "../src/capsules/settlement.js";
import { openCapsuleStore } from "../src/capsules/store.js";
import { normalizePolicy, reviewTransfer } from "../src/capsules/transfer.js";

const base =
  process.env.QAVVI_DEVNET_DIR ?? join(homedir(), ".qavvi-capsule-devnet");
const local = (name) => join(base, name);
const save = (name, data) =>
  writeFileSync(local(name), JSON.stringify(data), {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
function check(value) {
  if (!value) throw Error("Invalid devnet session.");
}
function read(name, max = 4096) {
  const fd = openSync(
    local(name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    check(
      stat.isFile() &&
        stat.nlink === 1 &&
        stat.uid === process.getuid() &&
        [0o600, 0o400].includes(stat.mode & 0o7777) &&
        stat.size > 0 &&
        stat.size <= max,
    );
    return readFileSync(fd, "utf8").trim();
  } finally {
    closeSync(fd);
  }
}

function generate(role) {
  const seed = randomBytes(32);
  try {
    const publicKey = ed25519.getPublicKey(seed);
    save(role + ".json", [...seed, ...publicKey]);
    return bs58.encode(publicKey);
  } finally {
    seed.fill(0);
  }
}

// Local, devnet-only Solana file wallet. No file path or private key is
// supplied by the reviewer. The signing seed is read only after confirmation.
function fileWallet(policy) {
  const feature = "solana:signTransaction";
  const chains = ["solana:devnet"];
  const account = {
    address: policy.sender,
    publicKey: bs58.decode(policy.sender),
    features: [feature],
    chains,
  };
  const wallet = {
    version: "1.0.0",
    accounts: [account],
    chains,
    features: {
      [feature]: {
        version: "1.0.0",
        supportedTransactionVersions: [0],
        async signTransaction(input) {
          check(input.account === account && input.chain === chains[0]);
          const bytes = new Uint8Array(input.transaction);
          const message = bytes.subarray(65);
          const transfer = reviewTransfer(message, policy);
          check(
            bytes[0] === 1 &&
              bytes.subarray(1, 65).every((x) => x === 0) &&
              transfer.lamports === "1000000" &&
              transfer.format === "v0",
          );
          const raw = JSON.parse(read("sender.json", 512));
          check(
            Array.isArray(raw) &&
              raw.length === 64 &&
              raw.every((n) => Number.isInteger(n) && n >= 0 && n < 256),
          );
          const seed = Uint8Array.from(raw.slice(0, 32));
          try {
            check(
              bs58.encode(Uint8Array.from(raw.slice(32))) === account.address &&
                bs58.encode(ed25519.getPublicKey(seed)) === account.address,
            );
            bytes.set(ed25519.sign(message, seed), 1);
            return [{ signedTransaction: bytes }];
          } finally {
            raw.fill(0);
            seed.fill(0);
          }
        },
      },
    },
  };
  return { wallet, account };
}

async function confirm({ transfer }, fee) {
  const terminal = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    console.log("Verified the worker against your Intel TDX pins.");
    console.log(
      "Solana devnet only. Send 0.001 test SOL plus up to",
      fee,
      "lamports in fees.",
    );
    console.log(
      "Approval shares transaction details with the devnet RPC for simulation and submission.",
    );
    console.log("From", transfer.sender);
    console.log("To", transfer.recipient);
    return (
      (await terminal.question(
        "Type SEND DEVNET to sign and submit once. ",
      )) === "SEND DEVNET"
    );
  } finally {
    terminal.close();
  }
}

let stage = "Check the command and private directory.";
async function run() {
  const command = process.argv[2];
  check(
    process.argv.length === 3 &&
      ["init", "probe", "submit", "verify"].includes(command),
  );
  check(typeof process.getuid === "function" && isAbsolute(base));
  if (command === "init") {
    check(realpathSync(resolve(base, "..")) === resolve(base, ".."));
    mkdirSync(base, { mode: 0o700 });
  }
  const dir = lstatSync(base);
  check(
    dir.isDirectory() &&
      realpathSync(base) === resolve(base) &&
      dir.uid === process.getuid() &&
      (dir.mode & 0o7777) === 0o700,
  );
  if (command === "init") {
    const policy = {
      genesisHash: genesis,
      sender: generate("sender"),
      recipient: generate("recipient"),
      maxLamports: "1000000",
    };
    save("policy.json", policy);
    console.log("Dedicated devnet test wallet", policy.sender);
    console.log("Use test SOL only. Give the operator only policy.json.");
    return;
  }
  stage = "Check your independently approved worker.json and measurements.";
  const { endpoint, workerPin, measurements } = JSON.parse(read("worker.json"));
  check(typeof workerPin === "string" && /^[0-9a-f]{64}$/.test(workerPin));
  const verifyHardware = createTdxVerifier({ measurements });
  const policy = normalizePolicy(JSON.parse(read("policy.json")));
  check(policy.genesisHash === genesis && policy.maxLamports === "1000000");
  if (command === "submit" || command === "probe") {
    stage =
      "Check the terminal, test wallet, worker token and session. Do not retry a reserved submission.";
    if (command === "submit") {
      check(process.stdin.isTTY && process.stdout.isTTY);
      check(!lstatSync(local("submission.json"), { throwIfNoEntry: false }));
    }
    const token = read("token.txt", 66);
    check(/^[0-9a-f]{64}$/.test(token));
    const transport = capsuleHttpTransport({
      url: endpoint,
      fetch: (url, init) =>
        fetch(url, {
          ...init,
          headers: { ...init.headers, authorization: "Bearer " + token },
        }),
    });
    const store = openCapsuleStore(local("challenges.sqlite"));
    try {
      if (command === "probe") {
        stage =
          "Could not verify the devnet review. Check the TDX host, release pins, policy, devnet and Intel access.";
        await runDevnet({
          policy,
          workerPin,
          verifyHardware,
          transport,
          store,
          probeOnly: true,
        });
        console.log(
          "TDX review verified against your release pins. No signature requested or transaction submitted.",
        );
        return;
      }
      stage =
        "Check funding, devnet, the attested worker, approval and simulation. No submission attempted.";
      const sent = await runDevnet({
        ...fileWallet(policy),
        policy,
        workerPin,
        verifyHardware,
        transport,
        store,
        confirm,
        reserve(record) {
          save("submission.json", record);
          const fd = openSync(base, constants.O_RDONLY | constants.O_DIRECTORY);
          try {
            fsyncSync(fd);
          } finally {
            closeSync(fd);
          }
          stage =
            "Submission reserved. Run verify to check status. Do not resubmit.";
          console.log("Reserved devnet signature", record.signature);
          return true;
        },
      });
      // Poll the single locally checked signature without repeatedly fetching
      // Intel collateral. The final check still authenticates the entire review.
      for (let i = 0; i < 20; i++) {
        await delay(2000);
        const status = await devnetRpc(fetch, "getSignatureStatuses", [[sent]]);
        const current = status?.value?.[0];
        if (current?.err || current?.confirmationStatus === "finalized") break;
      }
    } finally {
      store.close();
    }
  }
  stage =
    "Finality or attestation unverified. Run verify again without resubmitting.";
  const {
    review,
    signature,
    workerPin: previous,
  } = JSON.parse(read("submission.json", 65536));
  check(workerPin === previous && review?.capsule?.attestation);
  check(
    JSON.stringify(normalizePolicy(review.policy)) === JSON.stringify(policy),
  );
  const result = await verifyDevnetSettlement({
    review,
    signature,
    workerPin,
    verifyHardware,
  });
  check(result.hardwareVerified);
  console.log(JSON.stringify(result));
  console.log(
    "https://explorer.solana.com/tx/" + signature + "?cluster=devnet",
  );
}
run().catch(() => {
  console.error(stage);
  process.exitCode = 1;
});
