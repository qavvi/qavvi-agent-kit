// Compare only the published transfer with a separate RPC provider. The
// provider sees the caller's IP, the public signature and its slot.
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";
import bs58 from "bs58";
import { mainnetGenesis } from "../../../src/capsules/devnet-rpc.js";
import { decodeRpcJson } from "../../../src/capsules/readiness-archive.js";
import { checkPublicTransfer } from "../../../src/capsules/public-transfer.js";
import audit from "./audit.json" with { type: "json" };
import saved from "./transaction.json" with { type: "json" };

const source = "https://solana-rpc.publicnode.com";
const signature =
  "4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF";
const slot = 485853042;
const transactionIndex = 7;
const blockhash = "ADno9yGsTxJ8UzeA2FDsKAPfDBMJHDL4kYexhfoanf1r";

function check(ok) {
  if (!ok) throw Error("Public payment comparison failed.");
}

async function rpc(method, params, limit = 32768) {
  const id = crypto.randomUUID();
  const signal = AbortSignal.timeout(10_000);
  const reply = await fetch(source, {
    method: "POST",
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    referrerPolicy: "no-referrer",
    signal,
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method, id, params }),
  });
  if (
    reply.status !== 200 ||
    reply.redirected ||
    !reply.body ||
    !/^application\/json(?:\s*;|$)/i.test(reply.headers.get("content-type")) ||
    Number(reply.headers.get("content-length")) > limit
  ) {
    await reply.body?.cancel();
    throw Error("PublicNode response unavailable.");
  }
  const bytes = new Uint8Array(limit);
  let size = 0;
  for await (const chunk of reply.body) {
    signal.throwIfAborted();
    check(chunk instanceof Uint8Array && size + chunk.length <= limit);
    bytes.set(chunk, size);
    size += chunk.length;
  }
  signal.throwIfAborted();
  const data = decodeRpcJson(method, bytes.subarray(0, size));
  check(
    data?.jsonrpc === "2.0" &&
      data.id === id &&
      data.result != null &&
      !Object.hasOwn(data, "error"),
  );
  return data.result;
}

export async function corroborate() {
  const local = checkPublicTransfer(signature, saved);
  check(
    local.slot === slot &&
      local.transactionIndex === transactionIndex &&
      audit.signature === signature &&
      audit.slot === slot &&
      audit.transactionIndex === transactionIndex &&
      audit.blockhash === blockhash,
  );
  check((await rpc("getGenesisHash", [])) === mainnetGenesis);
  const options = {
    commitment: "finalized",
    maxSupportedTransactionVersion: 0,
  };
  const tx = await rpc("getTransaction", [
    signature,
    { ...options, encoding: "base64" },
  ]);
  const live = checkPublicTransfer(signature, tx);
  check(
    live.slot === slot &&
      (live.transactionIndex === undefined ||
        live.transactionIndex === transactionIndex) &&
      live.feeLamports === local.feeLamports &&
      isDeepStrictEqual(tx.transaction, saved.transaction) &&
      isDeepStrictEqual(tx.meta.preBalances, saved.meta.preBalances) &&
      isDeepStrictEqual(tx.meta.postBalances, saved.meta.postBalances),
  );
  const block = await rpc(
    "getBlock",
    [
      slot,
      {
        ...options,
        transactionDetails: "signatures",
        rewards: false,
      },
    ],
    4 * 1024 * 1024,
  );
  const list = block.signatures;
  check(
    block.blockhash === blockhash &&
      !Object.hasOwn(block, "error") &&
      !Object.hasOwn(block, "transactions") &&
      (!Object.hasOwn(block, "slot") || block.slot === slot) &&
      Array.isArray(list) &&
      list[transactionIndex] === signature &&
      new Set(list).size === list.length &&
      list.every(
        (s) =>
          typeof s === "string" &&
          s.length >= 64 &&
          s.length <= 88 &&
          bs58.decodeUnsafe(s)?.length === 64 &&
          s !== "1".repeat(64),
      ),
  );
  return { source, comparison: "match", slot, transactionIndex, blockhash };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    check(process.argv.length === 2);
    console.log(JSON.stringify(await corroborate()));
  } catch {
    console.log(JSON.stringify({ source, comparison: "unconfirmed" }));
    process.exitCode = 1;
  }
}
