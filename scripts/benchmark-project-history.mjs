import { constants } from "node:fs";
import { performance } from "node:perf_hooks";
import { maxHistoryBytes, parseProjectJson } from "../cli/project-json.mjs";
import { readPacket } from "../cli/vote-input.mjs";
import {
  compareProjectHistories,
  verifyProjectHistory,
} from "../src/project-history.mjs";

const fixture = new URL(
  "../tests/fixtures/project-history.json",
  import.meta.url,
);
const mint = "DKEDqRYTfbUCgpDoEDUMQCkDgKU2AzsviAKe9LLksGEf";
const tip = "1115ae415f244e43739a460947390810eec2d6726370dd45f8141b3500362e50";
const elapsed = (start) => Math.round((performance.now() - start) * 100) / 100;

function load(file) {
  if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK) throw Error();
  return readPacket(file, maxHistoryBytes);
}

function measure(bytes, expectedMint, count) {
  const start = performance.now();
  const history = parseProjectJson(bytes);
  const parseMs = elapsed(start);
  if (count && (history.rows.length !== 5 || history.rows[4].hash !== tip))
    throw Error();
  const replay = performance.now();
  let remaining = count;
  let verifiedRows = 0;
  let histories = 0;
  let longestHistory = 0;
  do {
    const candidate =
      remaining && remaining < history.rows.length
        ? { mint, rows: history.rows.slice(0, remaining) }
        : history;
    const report = verifyProjectHistory(candidate, { expectedMint });
    verifiedRows += report.records;
    longestHistory = Math.max(longestHistory, report.records);
    histories++;
    remaining -= report.records;
  } while (remaining > 0);
  return {
    workload: count ? "independent-fixture-replays" : "single-export",
    bytes: bytes.length,
    histories,
    verifiedRows,
    longestHistory,
    parseMs,
    verifyMs: elapsed(replay),
  };
}

// The first five rows are linked. The sixth repeats an earlier signed update,
// so this measures parsing a full-size file and rejecting a broken history.
// No signature is generated and no 4,096-record chain is claimed.
function boundary() {
  const { rows } = parseProjectJson(load(fixture));
  if (rows.length !== 5 || rows[4].hash !== tip) throw Error();
  const bytes = Buffer.alloc(maxHistoryBytes, 32);
  let cursor = bytes.write('{"mint":"' + mint + '","rows":[');
  for (let seq = 0; seq < 4096; seq++) {
    const row = JSON.stringify({ ...(rows[seq] ?? rows[1]), seq }, null, 2);
    cursor += bytes.write((seq ? ",\n" : "") + row, cursor);
  }
  if (bytes.write("]}", cursor) !== 2) throw Error();
  const start = performance.now();
  const history = parseProjectJson(bytes);
  const parseMs = elapsed(start);
  if (
    history.rows.length !== 4096 ||
    history.rows[5].record.payload.previous === tip
  )
    throw Error();
  const prefix = verifyProjectHistory(
    { mint, rows: history.rows.slice(0, 5) },
    { expectedMint: mint },
  );
  if (prefix.headHash !== tip) throw Error();
  const replay = performance.now();
  try {
    verifyProjectHistory(history, { expectedMint: mint });
  } catch {
    return {
      workload: "broken-link-rejection",
      bytes: bytes.length,
      rowsParsed: history.rows.length,
      verifiedPrefixRows: prefix.records,
      firstBrokenSequence: 5,
      parseMs,
      rejectMs: elapsed(replay),
    };
  }
  throw Error();
}

// Two full-size exports share five signed records. Vary only unsigned
// metadata. A non-BMP character forces the string beyond Latin-1.
function compareBoundary() {
  const seed = parseProjectJson(load(fixture));
  const { checkpoint } = verifyProjectHistory(seed, { expectedMint: mint });
  if (checkpoint.sequence !== 4 || checkpoint.headHash !== tip) throw Error();
  const header = JSON.stringify(seed).slice(0, -1) + ',"snapshot":"🟢';
  function padded(fill) {
    const bytes = Buffer.alloc(maxHistoryBytes, fill);
    if (bytes.write(header) !== Buffer.byteLength(header)) throw Error();
    bytes.write('"}', bytes.length - 2);
    return bytes;
  }
  const original = padded("a");
  const incoming = padded("b");
  const start = performance.now();
  const reference = parseProjectJson(original);
  const candidate = parseProjectJson(incoming);
  const parseMs = elapsed(start);
  const replay = performance.now();
  const result = compareProjectHistories(reference, candidate, {
    expectedMint: mint,
    checkpoint,
  });
  if (result.status !== "unchanged" || result.sharedRecords !== 5)
    throw Error();
  return {
    workload: "two-export-comparison",
    bytesPerExport: maxHistoryBytes,
    histories: 2,
    longestHistory: result.sharedRecords,
    verifiedRows: result.referenceRecords + result.candidateRecords,
    parseMs,
    verifyMs: elapsed(replay),
  };
}

function run(args) {
  if (args.length === 1 && args[0] === "--compare-boundary")
    return compareBoundary();
  if (args.length === 1 && args[0] === "--boundary") return boundary();
  if (
    args.length === 2 &&
    args[0] === "--batch" &&
    /^[1-9]\d{0,3}$/.test(args[1]) &&
    Number(args[1]) <= 4096
  )
    return measure(load(fixture), mint, Number(args[1]));
  if (
    args.length === 3 &&
    !args[0].startsWith("-") &&
    args[1] === "--mint" &&
    args[2]
  )
    return measure(load(args[0]), args[2], 0);
  throw Error();
}

try {
  const result = run(process.argv.slice(2));
  console.log(
    JSON.stringify({
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      ...result,
      peakRssKiB: process.resourceUsage().maxRSS,
    }),
  );
} catch {
  console.error(
    "History benchmark failed. Supply FILE --mint MINT, --batch 1..4096, --boundary or --compare-boundary.",
  );
  process.exitCode = 1;
}
