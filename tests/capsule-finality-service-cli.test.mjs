import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  chmodSync,
  statSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { encodeFinalityFrame } from "../src/capsules/finality.js";
import { readFinalityToken } from "../cli/finality-token.mjs";

const here = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const serve = here("../cli/serve-finality.mjs");
const verify = here("../cli/verify-finality.mjs");
const fixture = here("../examples/solana/finality-demo/");
const read = (name) => JSON.parse(readFileSync(join(fixture, name + ".json")));
const run = (...args) =>
  spawnSync(process.execPath, args, { encoding: "utf8", timeout: 10000 });
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-service-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const token = join(dir, "token.json");
  const result = run(serve, "--init-token", token);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { event: "token-created" });
  return { token, dir };
}
test("service demo withholds a proof on restart and the local client verifies it after the missing vote", () => {
  const result = run(serve, "--demo");
  assert.equal(result.status, 0, result.stderr);
  const demo = JSON.parse(result.stdout);
  assert.equal(demo.source, "synthetic-demo");
  assert.equal(demo.networkActivationVerified, false);
  assert.deepEqual(demo.afterRestart, {
    votesReverified: 5,
    missingEpoch: "11",
    httpStatus: 409,
  });
  assert.equal(demo.afterLateVote.slot, "1250");
  assert.equal(demo.afterLateVote.transactionInclusionVerified, false);
});

test("token creation refuses overwrites and the CLI only accepts private files", async (t) => {
  const { token, dir } = setup(t);
  const secret = await readFinalityToken(token);
  assert.equal(statSync(token).mode & 0o777, 0o600);
  const again = run(serve, "--init-token", token);
  assert.equal(again.status, 1);
  assert.equal(await readFinalityToken(token), secret);
  const link = join(dir, "link");
  symlinkSync(token, link);
  await assert.rejects(readFinalityToken(link), /private finality token/);
  chmodSync(token, 0o644);
  await assert.rejects(readFinalityToken(token), /private finality token/);
  chmodSync(token, 0o600);
  writeFileSync(token, "x".repeat(129));
  await assert.rejects(readFinalityToken(token), /private finality token/);
});

test(
  "two CLI processes check an exact block after a midstream restart and never use a fallback",
  { timeout: 30000 },
  async (t) => {
    const { dir, token } = setup(t);
    const secret = await readFinalityToken(token);
    const { epochs, proofs } = read("bundle");
    const { slot, blockId } = read("target");
    const trust = join(fixture, "trust.json");
    const epochFile = join(dir, "epochs.json");
    writeFileSync(epochFile, JSON.stringify(epochs));
    const common = [
      "--trust",
      trust,
      "--epochs",
      epochFile,
      "--db",
      join(dir, "votes.sqlite"),
      "--token-file",
      token,
    ];
    const frames = proofs.flatMap((p) =>
      p.chunks.map((c) =>
        Buffer.from(encodeFinalityFrame(Buffer.from(c, "base64"))),
      ),
    );
    const launches = new Set();
    t.after(() => {
      for (const child of launches) child.kill("SIGKILL");
    });
    async function start(...args) {
      const child = spawn(process.execPath, [serve, ...common, ...args]);
      launches.add(child);
      const closed = once(child, "close");
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (s) => {
        stderr += s;
      });
      const lines = createInterface({ input: child.stdout })[
        Symbol.asyncIterator
      ]();
      async function next(event) {
        const { value, done } = await lines.next();
        assert.equal(done, false, stderr);
        assert.equal(value.includes(secret), false);
        const data = JSON.parse(value);
        assert.equal(data.event, event);
        return data;
      }
      const opened = await next("opened");
      const ready = await next("ready");
      assert.deepEqual(opened.head, ready.head);
      return {
        ready,
        next,
        child,
        async finish(signal) {
          if (signal) child.kill(signal);
          const result = await closed;
          launches.delete(child);
          assert.equal(stderr.includes(secret), false);
          return result;
        },
      };
    }
    const check = (baseURL) =>
      run(
        verify,
        "--trust",
        trust,
        "--server",
        baseURL,
        "--slot",
        slot,
        "--block-id",
        blockId,
        "--token-file",
        token,
      );
    const first = await start("--input", "-");
    first.child.stdin.write(Buffer.concat(frames.slice(0, 15)));
    let last;
    for (const event of ["counted", "quorum", "counted", "quorum", "counted"])
      last = await first.next(event);
    assert.equal(last.head.count, 5);
    assert.equal(check(first.ready.baseURL).status, 1);
    assert.deepEqual(await first.finish("SIGKILL"), [null, "SIGKILL"]);
    assert.equal(run(serve, ...common, "--input", "-").status, 1);
    const second = await start("--anchor", last.head.digest, "--input", "-");
    assert.equal(second.ready.missingEpoch, "11");
    assert.equal(second.ready.voteCount, 5);
    assert.match(
      check(second.ready.baseURL).stderr,
      /no available verified proof/,
    );
    second.child.stdin.end(Buffer.concat(frames.slice(15)));
    const final = await second.next("quorum");
    assert.equal((await second.next("caught-up")).voteCount, 6);
    const reply = check(second.ready.baseURL);
    assert.equal(reply.status, 0, reply.stderr);
    const result = JSON.parse(reply.stdout);
    assert.equal(result.source, "local-service");
    assert.equal(result.networkActivationVerified, false);
    assert.equal(result.blockId, blockId);
    assert.equal(result.transactionInclusionVerified, false);
    assert.equal(check("https://example.invalid").status, 1);
    assert.deepEqual(await second.finish("SIGTERM"), [0, null]);
    const saved = await start("--anchor", final.head.digest);
    assert.equal(check(saved.ready.baseURL).status, 0);
    assert.deepEqual(await saved.finish("SIGINT"), [0, null]);
    const broken = await start("--anchor", final.head.digest, "--input", "-");
    broken.child.stdin.end(Buffer.from([0]));
    assert.deepEqual((await broken.next("halted")).head, final.head);
    assert.deepEqual(await broken.finish(), [1, null]);
  },
);
