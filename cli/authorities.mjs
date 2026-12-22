#!/usr/bin/env node
import { parseArgs } from "node:util";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  writeFileSync,
} from "node:fs";
import {
  authorityDevnet,
  authorityMainnet,
  authorityRpc,
  inspectAuthorities,
  maxAuthoritySnapshotBytes,
  readAuthorityBatch,
} from "../src/capsules/authorities.js";
import {
  checkAuthorityLock,
  createAuthorityLock,
  maxAuthorityLockBytes,
  parseAuthorityLock,
  readAuthorityLock,
} from "../src/capsules/authority-lock.js";

const help = `qavvi-authorities scan ADDRESS... [--save accounts.json]
qavvi-authorities inspect ADDRESS... --record accounts.json
qavvi-authorities lock ADDRESS... (--record accounts.json | --live) --out authorities.lock.json
qavvi-authorities check authorities.lock.json --sha256 HEX (--record accounts.json | --live) [--save accounts.json]

qavvi-authorities verify-approval LOCK --approval FILE --policy POLICY --policy-sha256 HEX [--devnet]
qavvi-authorities check LOCK --approval FILE --policy POLICY --policy-sha256 HEX (--record FILE | --live)
Verify-approval checks the ML-DSA-65 signatures against your pinned policy
offline. Check with the same flags also compares the Solana accounts.
Supply the SHA-256 of the policy from a separate trusted configuration.

Scan reads public accounts at one finalized Solana slot. Default network is
mainnet. Use --devnet to opt in to devnet. Use --min-slot N to reject older records.
Live reads use the public endpoint or QAVVI_AUTHORITY_RPC_URL (HTTPS).
Lock creates a new file and prints its SHA-256. Review the file and pin the
digest separately. Check compares every authority and program deployment
against the pin. Save never overwrites. Offline modes never contact an RPC.
Exit 0 means complete or matched, 2 invalid input or unavailable evidence,
3 changed or incomplete. This does not establish network consensus.`;

function check(
  ok,
  message = "Invalid arguments. Run qavvi-authorities --help.",
) {
  if (!ok) throw new InputError(message);
}
class InputError extends Error {}

function read(path, maxBytes) {
  let fd;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.size > 0 && stat.size <= maxBytes);
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      check(n > 0);
      offset += n;
    }
    check(fstatSync(fd).size === bytes.length);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    throw new InputError("Expected a bounded, regular UTF-8 input file.");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function load(path) {
  let raw;
  try {
    raw = JSON.parse(read(path, maxAuthoritySnapshotBytes));
  } catch {
    throw new InputError(
      "Expected a valid authority snapshot file up to 4 MiB.",
    );
  }
  return Array.isArray(raw) ? raw : [raw];
}
function save(path, text) {
  try {
    writeFileSync(path, text, { flag: "wx", mode: 0o600 });
  } catch {
    throw new InputError(
      "Cannot create output. Choose a new file in an existing directory.",
    );
  }
}
function emit(obj, allowed) {
  console.log(JSON.stringify(obj, null, 2));
  if (!allowed) process.exitCode = 3;
}

async function approved(text, v, genesisHash) {
  const pin = v["policy-sha256"];
  try {
    const {
      verifyAuthorityApproval,
      parseAuthorityApprovalPolicy,
      maxAuthorityPolicyBytes,
      maxAuthorityApprovalBytes,
    } = await import("../src/capsules/authority-approval.js");
    const policy = parseAuthorityApprovalPolicy(
      read(v.policy, maxAuthorityPolicyBytes),
      {
        sha256: pin,
        genesisHash,
      },
    );
    return verifyAuthorityApproval(
      text,
      read(v.approval, maxAuthorityApprovalBytes),
      policy,
    );
  } catch {
    throw new InputError(
      "Authority approval failed. Check the lock, policy pin, signatures and validity period.",
    );
  }
}

async function run() {
  const s = { type: "string" },
    b = { type: "boolean" };
  const {
    values: v,
    positionals: [cmd, ...args],
    tokens,
  } = parseArgs({
    options: {
      live: b,
      devnet: b,
      save: s,
      out: s,
      sha256: s,
      approval: s,
      policy: s,
      "policy-sha256": s,
      record: s,
      "min-slot": s,
      help: b,
    },
    tokens: true,
    allowPositionals: true,
    strict: true,
  });
  check(
    tokens.filter((t) => t.kind === "option").length === Object.keys(v).length,
  );
  if (v.help || !process.argv.slice(2).length) {
    console.log(help);
    return;
  }
  const approvalOnly = cmd === "verify-approval";
  const checking = cmd === "check" || approvalOnly;
  check(checking || ["scan", "inspect", "lock"].includes(cmd));
  check(args.length >= 1 && args.length <= (checking ? 1 : 10));
  for (const value of Object.values(v))
    check(value === true || (typeof value === "string" && value.length > 0));
  const live = cmd === "scan" || Boolean(v.live);
  const flags = [v.approval, v.policy, v["policy-sha256"]].filter(Boolean);
  check(flags.length === 0 || (checking && flags.length === 3 && !v.sha256));
  if (approvalOnly)
    check(flags.length === 3 && !live && !v.record && !v["min-slot"]);
  else check(live !== Boolean(v.record));
  check(!v.live || cmd === "lock" || cmd === "check");
  check(!v.save || (live && cmd !== "lock"));
  check((cmd === "lock") === Boolean(v.out));
  check(checking === Boolean(v.sha256 || v.approval));
  const genesisHash = v.devnet ? authorityDevnet : authorityMainnet;
  const minContextSlot =
    v["min-slot"] === undefined ? undefined : Number(v["min-slot"]);
  if (minContextSlot !== undefined)
    check(
      Number.isSafeInteger(minContextSlot) &&
        minContextSlot > 0 &&
        String(minContextSlot) === v["min-slot"],
    );
  const options = { genesisHash, minContextSlot };
  const rpc = () =>
    authorityRpc(
      globalThis.fetch,
      process.env.QAVVI_AUTHORITY_RPC_URL ??
        (v.devnet
          ? "https://api.devnet.solana.com"
          : "https://api.mainnet-beta.solana.com"),
    );
  let snapshots, output, allowed;
  if (checking) {
    const text = read(args[0], maxAuthorityLockBytes);
    const approval = v.approval ? await approved(text, v, genesisHash) : null;
    if (approvalOnly) return emit(approval, true);
    const expected = { ...options, sha256: approval?.sha256 ?? v.sha256 };
    try {
      parseAuthorityLock(text, expected);
    } catch {
      throw new InputError(
        "The lock is invalid, on another network, or does not match the SHA-256 pin.",
      );
    }
    if (live) {
      const result = await readAuthorityLock(text, { ...expected, rpc: rpc() });
      output = result.check;
      snapshots = result.reads.map((r) => r.snapshot);
    } else {
      output = checkAuthorityLock(text, load(v.record), expected);
    }
    if (approval) {
      const now = Math.floor(Date.now() / 1000);
      check(
        now >= approval.issuedAt && now < approval.expiresAt,
        "Approval outside its validity period.",
      );
      output = { ...output, approval };
    }
    allowed = output.matched;
  } else {
    check(new Set(args).size === args.length);
    if (live) {
      snapshots = (
        await readAuthorityBatch({ ...options, addresses: args, rpc: rpc() })
      ).map((r) => r.snapshot);
    } else snapshots = load(v.record);
    check(
      snapshots.length === args.length,
      "Provide one public address per record in the same order.",
    );
    const reports = snapshots.map((snapshot, i) =>
      inspectAuthorities(snapshot, { ...options, address: args[i] }),
    );
    check(
      reports.every((r) => r.slot === reports[0].slot),
      "Accounts must share one observation slot.",
    );
    allowed = reports.every((r) => r.complete);
    if (cmd === "lock") {
      check(allowed, "Cannot pin incomplete authority coverage.");
      const { text, sha256, lock } = createAuthorityLock(snapshots, {
        ...options,
        addresses: args,
      });
      save(v.out, text);
      output = { sha256, lock };
    } else output = { reports, complete: allowed, consensusVerified: false };
  }
  if (v.save) {
    const body =
      JSON.stringify(snapshots.length === 1 ? snapshots[0] : snapshots) + "\n";
    check(
      Buffer.byteLength(body) <= maxAuthoritySnapshotBytes,
      "Split this snapshot into smaller groups.",
    );
    save(v.save, body);
  }
  emit(output, allowed);
}
try {
  await run();
} catch (e) {
  // Neither raw arguments, provider RPC URLs nor records belong in diagnostics.
  console.error(
    e instanceof InputError
      ? e.message
      : "Could not validate authority evidence. Check addresses, network, slot and RPC availability.",
  );
  process.exitCode = 2;
}
