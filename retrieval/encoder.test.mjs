import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile, copyFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { assets, cache, revision } from "./assets.mjs";
import { openEncoder } from "./encoder.mjs";

function dot(a, b) {
  return a.reduce((n, x, i) => n + x * b[i], 0);
}

test("real, offline MiniLM returns normalized vectors in order and ranks related statements first", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network call"),
  );
  const encoder = await openEncoder();
  t.after(() => encoder.close());
  const input = [
    "I like to play football.",
    "Soccer is my favorite sport.",
    "Please close the window.",
  ];
  const vectors = await encoder.embed(input);
  assert.equal(vectors.length, input.length);
  for (const v of vectors) {
    assert.ok(Array.isArray(v));
    assert.equal(v.length, 384);
    assert.ok(v.every(Number.isFinite));
    assert.ok(Math.abs(Math.hypot(...v) - 1) < 1e-6);
  }
  const [a, b, c] = vectors;
  assert.ok(dot(a, b) > dot(a, c) + 0.2);
  assert.deepEqual(await encoder.embed([input[1], input[0]]), [b, a]);
  assert.equal(fetch.mock.callCount(), 0);
});

test("the full batch fails on any invalid string and no input is silently truncated", async (t) => {
  const encoder = await openEncoder();
  t.after(() => encoder.close());
  for (const input of [
    [],
    Array(65).fill("message"),
    null,
    [""],
    [" \n"],
    [42],
    ["a\u0000b"],
    ["bad\ud800"],
    ["a".repeat(2001)],
    ["short", "cat ".repeat(255)],
  ]) {
    await assert.rejects(encoder.embed(input), TypeError);
  }
  // 254 single-piece words plus [CLS] and [SEP].
  const result = await encoder.embed(["cat ".repeat(254)]);
  assert.equal(result.length, 1);
  assert.equal(result[0].length, 384);
});

test("cancellation, concurrent use and shutdown never cross batches", async (t) => {
  const encoder = await openEncoder();
  t.after(() => encoder.close());
  await assert.rejects(encoder.embed(["example"], AbortSignal.abort()), {
    name: "AbortError",
  });
  const c = new AbortController();
  const task = encoder.embed(["one", "two"], c.signal);
  const other = encoder.embed(["different"]);
  c.abort();
  await assert.rejects(other, /busy/);
  await assert.rejects(task, { name: "AbortError" });
  assert.equal((await encoder.embed(["third"])).length, 1);
  const end = encoder.embed(["last"]);
  const closed = encoder.close();
  await assert.rejects(end, /failed/);
  await closed;
  await assert.rejects(encoder.embed(["closed"]), /unavailable/);
});

test("missing or tampered model and tokenizer assets fail at startup with no fetch or sensitive error output", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "qavvi-local-model-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, ".cache", "qavvi", "all-MiniLM-L6-v2", revision);
  const load = () => {
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      globalThis.fetch=()=>process.exit(2);
      const {openEncoder}=await import(${JSON.stringify(new URL("./encoder.mjs", import.meta.url).href)});
      try{const encoder=await openEncoder();await encoder.close();process.exitCode=3;}
      catch(err){if(!err.message.startsWith("Local MiniLM encoder unavailable.")) process.exitCode=4;}
    `,
      ],
      {
        encoding: "utf8",
        env: { HOME: home, USERPROFILE: home },
        timeout: 10000,
      },
    );
    assert.equal(result.status, 0);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
  };
  load();
  for (const asset of assets) {
    const target = join(path, asset.path);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(join(cache, asset.path), target);
  }
  for (const asset of assets) {
    const target = join(path, asset.path);
    await writeFile(target, new Uint8Array(asset.size));
    load();
    await copyFile(join(cache, asset.path), target);
  }
});
