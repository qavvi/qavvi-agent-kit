import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sealArchive } from "../src/capsules/archive-codec.js";
import { mainnetGenesis } from "../src/capsules/devnet-rpc.js";
import { createSolanaWorker } from "../src/capsules/solana.js";
import { TOKEN_PROGRAM_ID } from "../src/capsules/token.js";

const cli = fileURLToPath(new URL("../cli/recover-usdc.mjs", import.meta.url));
const dir = mkdtempSync(join(realpathSync(tmpdir()), "recover-usdc-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const save = (name, value) => writeFileSync(join(dir, name), value, { mode: 0o600 });
const json = (value) => JSON.stringify(value, null, 2) + "\n";
const inspect = ["archive.json", "--passphrase-file", "key"];
const verify = [...inspect, "--verify", "--order", "terms.json"];
const passphrase = "  " + randomBytes(24).toString("hex") + "  ";
let archive, terms, bad;

// Only the test harness supplies local worker evidence. No CLI argument,
// file field or environment variable changes the production trust pins.
before(async () => {
  const worker = await createSolanaWorker({
    seed: randomBytes(32),
    walletPolicy: true,
    attest: (bytes) => bytes,
  });
  const mock =
    "data:text/javascript," +
    encodeURIComponent(`
    export const local={};
    export const paymentTransport=()=>local.worker;
    export const paymentTrust=()=>local.trust;
  `);
  const { local } = await import(mock);
  local.worker = worker;
  local.trust = {
    workerPin: worker.fingerprint,
    verifyHardware: ({ quote, reportData }) => Buffer.from(quote).equals(reportData),
  };
  const hooks = registerHooks({
    resolve(id, context, next) {
      if (
        id === "./payment-trust.js" &&
        /\/usdc-(guard|recovery)\.js$/.test(context.parentURL)
      )
        return { shortCircuit: true, url: mock };
      return next(id, context);
    },
  });
  const seed = randomBytes(32);
  const network = globalThis.fetch;
  globalThis.fetch = () => assert.fail("Unexpected fixture network access");
  try {
    const {
      createMainnetUsdcPayment,
      reviewMainnetUsdcPayment,
      createUsdcPaymentRecovery,
      usdcMint,
    } = await import("../src/capsules/usdc.js");
    const amount = "12500000";
    const sender = bs58.encode(ed25519.getPublicKey(seed));
    const recipient = bs58.encode(ed25519.getPublicKey(randomBytes(32)));
    const challenge = randomBytes(32).toString("hex");
    const message = createMainnetUsdcPayment({
      sender,
      recipient,
      amount,
      recentBlockhash: bs58.encode(randomBytes(32)),
    });
    const { review } = await reviewMainnetUsdcPayment({
      message,
      sender,
      recipient,
      amount,
      challenge,
    });
    const sig = ed25519.sign(message, seed);
    const wire = Uint8Array.of(1, ...sig, ...message);
    archive = await createUsdcPaymentRecovery({
      review,
      signedTransaction: wire,
      passphrase,
    });
    bad = await sealArchive(
      archive.version,
      { review, signature: bs58.encode(new Uint8Array(64)) },
      passphrase,
      () => {},
    );
    terms = {
      expectedMessage: Buffer.from(message).toString("base64"),
      expectedChallenge: challenge,
      sender,
      recipient,
      amount,
      maxFeeLamports: "5000",
    };
    const token = (accountIndex, owner, value) => ({
      accountIndex,
      owner,
      programId: TOKEN_PROGRAM_ID,
      mint: usdcMint,
      uiTokenAmount: { amount: value, decimals: 6 },
    });
    save(
      "fixture.json",
      json({
        pin: worker.fingerprint,
        signature: bs58.encode(sig),
        genesis: mainnetGenesis,
        record: {
          slot: 1000,
          version: 0,
          transaction: [Buffer.from(wire).toString("base64"), "base64"],
          meta: {
            err: null,
            fee: 5000,
            preBalances: [90000, 2039280, 2039280, 1, 1461600],
            postBalances: [85000, 2039280, 2039280, 1, 1461600],
            preTokenBalances: [token(1, sender, amount), token(2, recipient, "0")],
            postTokenBalances: [token(1, sender, "0"), token(2, recipient, amount)],
          },
        },
      }),
    );
  } finally {
    globalThis.fetch = network;
    hooks.deregister();
    worker.close();
    seed.fill(0);
  }

  // A child process tests actual argv, file reads, stdout, stderr and exit
  // codes. Record every attempted RPC, even if a rejection is caught.
  save(
    "offline.mjs",
    `
    import { appendFileSync, readFileSync } from "node:fs";
    import { registerHooks } from "node:module";
    import assert from "node:assert/strict";
    const {pin,signature,genesis,record}=JSON.parse(readFileSync("fixture.json"));
    const mode=readFileSync("mode","utf8");
    const event=name=>appendFileSync("trace",name+"\\n");
    globalThis.fetch=(url,init)=>{
      event("fetch");
      assert.equal(url,"https://api.mainnet.solana.com");
      const {jsonrpc,id,method,params}=JSON.parse(init.body);
      if(method==="getGenesisHash") {
        assert.deepEqual(params,[]);
        return Response.json({jsonrpc,id,result:genesis});
      }
      assert.equal(method,"getTransaction");
      assert.deepEqual(params,[signature,{commitment:"finalized",encoding:"base64",maxSupportedTransactionVersion:0}]);
      if(mode==="fault") throw Error("private diagnostic "+signature);
      if(mode==="mismatch") record.meta.postTokenBalances[1].uiTokenAmount.amount="1";
      return Response.json({jsonrpc,id,result:mode==="pending"?null:record});
    };
    if(mode!=="release") {
      globalThis.fixture={workerPin:pin,verifyHardware({quote,reportData}){
        event("tdx");
        if(mode==="no-collateral") throw Error("private collateral error");
        return Buffer.from(quote).equals(reportData);
      }};
      registerHooks({
        resolve(id,context,next){
          if(id.endsWith("/payment-trust.js"))
            return {shortCircuit:true,url:"data:text/javascript,export const paymentTrust=()=>globalThis.fixture"};
          return next(id,context);
        },
      });
    }
  `,
  );
});

beforeEach(() => {
  save("archive.json", json(archive));
  save("terms.json", json(terms));
  save("key", passphrase + "\r\n");
});

const failed = "USDC recovery check failed. No payment sent or credited.\n";
const pending = "USDC finalization unknown. Check status before taking action.\n";
function run(args, code = 1, mode = "ok", trace = []) {
  save("mode", mode);
  save("trace", "");
  const { stdout, stderr, status } = spawnSync(
    process.execPath,
    ["--import", "./offline.mjs", cli, ...args],
    {
      cwd: dir,
      encoding: "utf8",
      timeout: 15000,
      maxBuffer: 16384,
      env: {},
    },
  );
  assert.equal(status, code);
  assert.ok(
    stderr === (code === 2 ? pending : code === 1 ? failed : ""),
    "unsafe or unexpected stderr",
  );
  assert.ok(
    readFileSync(join(dir, "trace"), "utf8") ===
      trace.map((name) => name + "\n").join(""),
    "unexpected external read",
  );
  if (code !== 0) assert.ok(stdout === "", "unsafe error output");
  return stdout;
}
const calls = ["tdx", "fetch", "fetch"];

test("offline inspection only reports signature and unchecked boundaries", () => {
  assert.ok(run(["--help"], 0).includes("--verify --order"));
  const result =
    JSON.stringify({
      mode: "inspect",
      walletSignatureVerified: true,
      hardware: "unchecked",
      order: "unchecked",
      settlement: "unchecked",
      authorizesCredit: false,
    }) + "\n";
  assert.ok(run(inspect, 0) === result);
  save("key", passphrase);
  chmodSync(join(dir, "key"), 0o400);
  try {
    assert.ok(run(inspect, 0) === result);
  } finally {
    chmodSync(join(dir, "key"), 0o600);
  }
  run(inspect, 1, "release");
  save("archive.json", json(bad));
  run(inspect);
});

test("an explicit order verifies without revealing transaction ID, review, slot or fee", () => {
  assert.ok(
    run(verify, 0, "ok", calls) ===
      JSON.stringify({
        mode: "verify",
        walletSignatureVerified: true,
        hardware: "verified",
        order: "matched",
        settlement: "rpc-finalized",
        authorizesCredit: false,
      }) +
        "\n",
  );
  run(verify, 2, "pending", calls);
  run(verify, 1, "fault", calls);
  run(verify, 1, "mismatch", calls);
  run(verify, 1, "no-collateral", ["tdx"]);
  save("terms.json", json({ ...terms, maxFeeLamports: "4999" }));
  run(verify, 1, "ok", calls);
  save("terms.json", json(terms));
  // Our synthetic fixture must never satisfy the actual release pins.
  run(verify, 1, "release");
});

test("ambiguous arguments never opt into the network", () => {
  for (const args of [
    [],
    ["archive.json"],
    ["archive.json", "--passphrase", "sentinel-secret"],
    [...inspect, "--verify"],
    [...inspect, "--order", "terms.json"],
    [...verify, "--verify"],
    [...inspect, "--verify", "--order", "-"],
    ["--verify", ...inspect],
  ])
    run(args);
});

test("strict terms and checkout mismatch fail before verification reads", () => {
  const text = json(terms);
  for (const malformed of [
    text.replace("{", '{ "sender": "different",'),
    text.replace("{", '{ "s\\u0065nder": "different",'),
    json({ ...terms, unexpected: true }),
    json({ ...terms, amount: 12500000 }),
    json({ ...terms, expectedChallenge: "a".repeat(64) }),
    json({ ...terms, expectedMessage: terms.expectedMessage + "=" }),
    json({ ...terms, maxFeeLamports: "05000" }),
    json({ ...terms, amount: "12500001" }),
  ]) {
    save("terms.json", malformed);
    run(verify);
  }
});

test("bounded regular private files, no path or passphrase disclosure", () => {
  const key = join(dir, "key");
  chmodSync(key, 0o644);
  try {
    run(inspect);
  } finally {
    chmodSync(key, 0o600);
  }
  for (const value of [
    "short",
    "\ufeff" + passphrase,
    "wrong-secret-value",
    passphrase + "\n\n",
    Buffer.from([0xff]),
    "x".repeat(4097),
  ]) {
    save("key", value);
    run(inspect);
  }
  save("key", passphrase + "\n");
  symlinkSync(key, join(dir, "key-alias"));
  symlinkSync(dir, join(dir, "dir-alias"));
  for (const path of ["key-alias", "dir-alias/key", "missing", ".", "/dev/null"])
    run(["archive.json", "--passphrase-file", path]);
  linkSync(key, join(dir, "key-hardlink"));
  try {
    run(inspect);
  } finally {
    rmSync(join(dir, "key-hardlink"));
  }
  chmodSync(join(dir, "terms.json"), 0o644);
  try {
    run(verify);
  } finally {
    chmodSync(join(dir, "terms.json"), 0o600);
  }
  save("terms.json", " ".repeat(4097));
  run(verify);
  for (const value of [
    " ".repeat(96 * 1024 + 1),
    json(archive).replace("{", '{ "salt":"bad",'),
    json({ ...archive, iv: "invalid" }),
  ]) {
    save("archive.json", value);
    run(inspect);
  }
});
