import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  linkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const file = (name) => fileURLToPath(new URL(name, import.meta.url));
const cli = file("../cli/quantum.mjs");
const native = file("../benchmarks/readiness-transfer.json");
const first = file(
  "../examples/quantum-readiness/evidence/rpc/02-transfer.json",
);
const swap = file("../examples/quantum-readiness/evidence/rpc/06-swap.json");
const state = file("./fixtures/vector/06-swap-prior.json");
const policy = file("./fixtures/vector/06-swap-policy.json");
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const benchmark = JSON.stringify(
  json(
    file(
      "../examples/quantum-readiness/benchmarks/first-vector-536145689.json",
    ),
  ).raw,
);
function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-quantum-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return (name, bytes) => {
    const path = join(dir, name);
    writeFileSync(path, bytes);
    return path;
  };
}

function run(args, status = 0, shim = "globalThis.fetch=()=>process.exit(99)") {
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "data:text/javascript," + encodeURIComponent(shim),
      cli,
      ...args,
    ],
    { encoding: "utf8", timeout: 15000 },
  );
  assert.equal(result.status, status, result.error?.message ?? result.stderr);
  if (status === 2) {
    assert.equal(result.stdout, "");
    assert.equal(
      result.stderr.trim(),
      "Quantum check failed. Check the inputs and options with --help.",
    );
    return;
  }
  if (args[0] === "--help") return result.stdout;
  const report = JSON.parse(result.stdout);
  assert.equal(report.passes, status === 0);
  return report;
}

test("CLI documents its modes and labels raw budget input", () => {
  const help = run(["--help"]);
  assert.match(help, /Only simulate uses the network/);
  for (const flag of [
    "--expect-id",
    "--transaction-sha256",
    "--require-evidence-pins",
    "--require-feasible-samples",
  ])
    assert.ok(help.includes(flag));
  const budget = run(["budget", "167059"]);
  assert.equal(budget.source, "raw-cu");
  assert.equal(budget.recommendedLimit, 183765);
  assert.equal(
    run(["budget", "167059", "--max-cu", "180000"], 1).recommendedLimit,
    null,
  );
  run(["budget", "150", "--headroom-bps", "0", "--min-samples", "2"], 1);
});

test("CLI checks native records and pins Vector state, swap policy and wire", (t) => {
  const report = run(["verify", native]);
  assert.equal(report.authorizationVerified, true);
  assert.equal(report.budget.max, 150);
  const save = temporary(t);
  const wire = save(
    "wire.bin",
    Buffer.from(json(swap).transaction[0], "base64"),
  );
  const options = ["verify", swap, "--state", state, "--policy", policy];
  const checked = run([...options, "--wire", wire]);
  assert.equal(checked.authorizationVerified, true);
  assert.equal(checked.reports[0].swapPolicyMatched, true);
  run([...options, "--wire", save("bad.bin", Buffer.alloc(8))], 2);
  run(["verify", swap], 2);
});

test("CLI measure and compare use independent records and enforce regression gates", (t) => {
  const best = temporary(t)("best.json", benchmark);
  assert.equal(run(["measure", first, best]).budget.count, 2);
  assert.equal(run(["compare", "--baseline", first, best]).current.p95, 167059);
  run(["compare", "--baseline", best, first], 1);
  run(["compare", "--baseline", best, first, "--max-regression-bps", "100"]);
  run(["compare", "--baseline", best, "--baseline", best, first], 2);
});

test("CLI checks original records on both sides of a comparison", (t) => {
  const save = temporary(t);
  const earlier = JSON.stringify(json(first));
  const ambiguous = (text) =>
    text.replace('"err":null', '"err":"private","err":null');
  const badBefore = save("bad-before.json", ambiguous(earlier));
  const badAfter = save("bad-after.json", ambiguous(benchmark));
  run(["compare", "--baseline", badBefore, save("best.json", benchmark)], 2);
  run(["compare", "--baseline", first, badAfter], 2);
});

test("CLI rejects ambiguous JSON before measuring, verifying or sending to Edgenet", (t) => {
  const save = temporary(t);
  const text = JSON.stringify(json(native));
  for (const edited of [
    text.replace(
      '"transaction":',
      '"transact\\u0069on":"private","transaction":',
    ),
    text.replace('"fee":5000', '"fee":5000.00000000000000001'),
    text.replace("{", '{"transactionId":"private",'),
  ]) {
    assert.notEqual(edited, text);
    const path = save("edited.json", edited);
    run(["measure", path], 2);
    run(["verify", path], 2);
    run(["simulate", "--edgenet", path], 2);
  }
});

test("CLI rejects invalid input without echoing contents or accessing the network", (t) => {
  const save = temporary(t);
  for (const args of [
    ["measure", save("secret.json", "secret data")],
    ["measure", save("large.json", Buffer.alloc(512 * 1024 + 1))],
    ["measure", ...Array(129).fill(native)],
    ["budget", "2e3"],
    ["budget", "123", "--max-cu", "1", "--max-cu", "2"],
    ["compare", native],
    ["measure", native, "--max-regression-bps", "1"],
    ["verify", native, native],
    ["simulate", native],
    ["simulate", "--edgenet", native, "--headroom-bps", "999999"],
  ])
    run(args, 2);
});

const mock = (fail = false) => `globalThis.fetch=async(url,opts)=>{
    const {id,method,params}=JSON.parse(opts.body);
    if(url!=="https://edgenet.solana.com") process.exit(98);
    if(method==="getGenesisHash") return Response.json({id,jsonrpc:"2.0",result:"wnK3YuJPu95kQmNkCsSNZVphQBANPDxqXVrwBQndFWk"});
    if(method!=="simulateTransaction" || params[1].sigVerify!==false || Buffer.from(params[0],"base64").subarray(-2420).some(Boolean)) process.exit(97);
    return Response.json({id,jsonrpc:"2.0",result:{context:{slot:700000},value:{err:${fail ? '"AccountNotFound"' : "null"},unitsConsumed:150,replacementBlockhash:{blockhash:"11111111111111111111111111111111"}}}});
  }`;

test("CLI simulation requires explicit Edgenet opt-in and supports JSON or binary", (t) => {
  const wire = temporary(t)(
    "signed.bin",
    Buffer.from(json(native).transaction[0], "base64"),
  );
  const args = ["simulate", "--edgenet", "--samples", "1"];
  assert.equal(run([...args, native], 0, mock(false)).budget.max, 150);
  assert.equal(run([...args, wire], 1, mock(true)).budget, null);
  const over = mock().replace("unitsConsumed:150", "unitsConsumed:20001");
  run([...args, native], 2, over);
});

test("simulation distinguishes a re-signed transfer from a refreshed message", (t) => {
  const save = temporary(t);
  const mixed = json(file("./interop/solana-kit/fixtures/mixed.json"));
  const id = "fcc5f0e28d42ac273daa8d4110fa3226a5a746702313a16b23e843ffbeee9f03";
  const args = ["simulate", "--edgenet", "--samples", "1"];
  const digest = ["--transaction-sha256", mixed[0].wireSha256];
  for (const { name, wireBase64 } of mixed) {
    const input = save(name + ".bin", Buffer.from(wireBase64, "base64"));
    const byId = [...args, input, "--expect-id", id];
    if (name === "refreshed") run(byId, 2);
    else assert.equal(run(byId, 0, mock()).transactionId, id);
    if (name === "original") {
      const checked = run(
        [...byId, ...digest, "--require-evidence-pins"],
        0,
        mock(),
      );
      assert.equal(checked.transactionId, id);
    } else run([...args, input, ...digest], 2);
  }
});

test("simulation pins the entire JSON file and rejects missing or invalid pins before RPC", (t) => {
  const save = temporary(t);
  const text = readFileSync(native, "utf8");
  const input = save("transfer.json", text);
  const sha = (data) => createHash("sha256").update(data).digest("hex");
  const id = "156bbff38a6f13cb9ca1de20ba3fafb71f2180836cd18a35db67d9a85e0879ea";
  const digest = ["--transaction-sha256", sha(text)];
  const pin = ["--expect-id", id];
  const args = ["simulate", "--edgenet", "--samples", "1"];
  const required = "--require-evidence-pins";
  assert.equal(
    run([...args, input, required, ...digest], 0, mock()).transactionId,
    id,
  );
  assert.equal(
    run([...args, input, ...digest, ...pin], 1, mock(true)).budget,
    null,
  );
  for (const flags of [
    [required],
    [required, ...pin],
    [...pin, ...pin],
    [...digest, ...digest],
    ["--expect-id", ""],
    ["--expect-id", id.toUpperCase(), ...digest],
    ["--transaction-sha256", sha(text).toUpperCase()],
    [
      "--transaction-sha256",
      sha(Buffer.from(json(input).transaction[0], "base64")),
    ],
  ])
    run([...args, input, ...flags], 2);
  run(["simulate", input, ...digest, ...pin], 2);
  run(["verify", input, ...digest], 2);
  run([...args, save("edited.json", text + "\n"), ...pin, ...digest], 2);
  const mislabeled = JSON.stringify({
    ...json(input),
    transactionId: "private",
  });
  run(
    [
      ...args,
      save("wrong.json", mislabeled),
      "--transaction-sha256",
      sha(mislabeled),
    ],
    2,
  );
  symlinkSync(input, input + ".link.json");
  run([...args, input + ".link.json", ...digest], 2);
  linkSync(input, input + ".hard.json");
  run([...args, input, ...digest], 2);
});

test("CLI can require a feasible sample count before contacting Edgenet", () => {
  const flag = "--require-feasible-samples";
  const args = ["simulate", "--edgenet", native];
  const single = [...args, "--samples", "1"];
  // The default shim exits 99 on any fetch, including the genesis check.
  run([...single, flag, "--min-samples", "2"], 2);
  run([...args, flag, "--min-samples", "4"], 2);
  run([...args, flag, "--samples", "10", "--min-samples", "11"], 2);
  run([...single, flag, flag], 2);
  run(["simulate", native, flag], 2);
  run(["measure", native, flag], 2);
  run([...single, flag, "--require-evidence-pins"], 2);
  run([...single, "--min-samples", "2"], 1, mock());
  run([...single, flag, "--min-samples", "1"], 0, mock());
  run([...single, flag, "--max-cu", "100"], 1, mock());
});
