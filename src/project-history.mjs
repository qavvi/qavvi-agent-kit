import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { address, fields } from "./capsules/wire.js";
import { mainnetGenesis } from "./capsules/devnet-rpc.js";
import { maxCheckpointBytes, parseProjectJson } from "./project-json.mjs";
import { verifyProjectRecord } from "./project-record.mjs";
import { checkLaunchBinding, readProjectExecution } from "./project-launch.mjs";
import {
  compareCreator,
  projectAuthorityAccounts,
} from "./project-authority.mjs";
export { projectAuthorityAccounts };

const maxRows = 4096;
const format = "qavvi.project-checkpoint.v1";
const digest = (v) => bytesToHex(sha256(new TextEncoder().encode(v)));
const isDigest = (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
function check(condition) {
  if (!condition) throw Error("Invalid project history or pins.");
}

function shape(value, required, optional) {
  return fields(value, [
    ...required,
    ...optional.filter((k) => Object.hasOwn(value, k)),
  ]);
}

function readCheckpoint(value, mint) {
  const c = fields(value, [
    "format",
    "mint",
    "creator",
    "initialFingerprint",
    "firstHash",
    "sequence",
    "headHash",
    "activeFingerprint",
  ]);
  check(c.format === format && c.mint === mint && address(c.creator));
  check(
    [c.initialFingerprint, c.firstHash, c.headHash, c.activeFingerprint].every(
      isDigest,
    ),
  );
  check(
    Number.isSafeInteger(c.sequence) &&
      c.sequence >= 0 &&
      c.sequence < maxRows &&
      !Object.is(c.sequence, -0),
  );
  check(
    c.sequence === 0
      ? c.firstHash === c.headHash &&
          c.initialFingerprint === c.activeFingerprint
      : c.firstHash !== c.headHash,
  );
  return c;
}

function historyEnvelope(bundle) {
  const data = shape(bundle, ["mint", "rows"], ["more", "snapshot"]);
  check(!Object.hasOwn(data, "more") || data.more === false);
  const { rows } = data;
  check(Array.isArray(rows));
  const count = rows.length;
  check(Number.isSafeInteger(count) && count > 0 && count <= maxRows);
  return { data, count };
}

// Parsing only checks the file encoding and envelope. Keep signature checks
// and the caller's independent trust decisions in the existing verifier.
export function parseProjectHistory(bytes) {
  try {
    const { data } = historyEnvelope(parseProjectJson(bytes));
    address(data.mint);
    return data;
  } catch {
    throw Error("Could not parse the project history.");
  }
}

export function parseProjectCheckpoint(bytes, expectedMint) {
  try {
    address(expectedMint);
    const data = parseProjectJson(bytes, maxCheckpointBytes);
    return Object.freeze(readCheckpoint(data, expectedMint));
  } catch {
    throw Error("Could not parse the project checkpoint.");
  }
}

function readOptions(options) {
  const o = shape(
    options,
    ["expectedMint"],
    ["expectedCreator", "initialFingerprint", "checkpoint"],
  );
  address(o.expectedMint);
  if (Object.hasOwn(o, "expectedCreator")) address(o.expectedCreator);
  if (Object.hasOwn(o, "initialFingerprint")) {
    check(
      typeof o.initialFingerprint === "string" &&
        /^[0-9a-fA-F]{64}$/.test(o.initialFingerprint),
    );
    o.initialFingerprint = o.initialFingerprint.toLowerCase();
  }
  if (Object.hasOwn(o, "checkpoint")) {
    o.checkpoint = readCheckpoint(o.checkpoint, o.expectedMint);
    check(!o.expectedCreator || o.checkpoint.creator === o.expectedCreator);
    check(
      !o.initialFingerprint ||
        o.checkpoint.initialFingerprint === o.initialFingerprint,
    );
  }
  return o;
}

// Compare only authenticated record content. Neither timestamps nor the
// registry's creator observation can resolve a conflict between histories.
function compare(pin, current, atPin) {
  if (!pin) return { status: "baseline" };
  const conflicts = [];
  if (pin.creator !== current.creator) conflicts.push("creator");
  if (pin.firstHash !== current.firstHash) conflicts.push("firstHash");
  if (pin.initialFingerprint !== current.initialFingerprint)
    conflicts.push("initialFingerprint");

  // At sequence zero the first record and key already cover both checks.
  // A shorter export can contradict the identity but has no row at the pin.
  if (pin.sequence > 0 && pin.sequence <= current.sequence) {
    if (pin.headHash !== atPin.hash) conflicts.push("headHash");
    if (pin.activeFingerprint !== atPin.fingerprint)
      conflicts.push("activeFingerprint");
  }
  if (conflicts.length)
    return { status: "diverged", conflictFields: Object.freeze(conflicts) };
  if (current.sequence < pin.sequence) return { status: "shorter" };
  return {
    status: current.sequence === pin.sequence ? "unchanged" : "advanced",
  };
}

// Project updates may point to arbitrary websites. Return digests and indexes
// so callers can inspect the corresponding verified fields without printing
// untrusted URLs or treating an update as a new official project homepage.
function event(seq, hash, p, fingerprint, lastLink) {
  const common = { sequence: seq, hash, kind: p.kind };
  if (p.kind === "rotation")
    return { ...common, from: fingerprint, to: p.nextFingerprint };
  if (p.kind === "treasury")
    return {
      ...common,
      recipient: p.recipient,
      lamports: p.lamports,
      feeLamports: p.feeLamports,
      messageHash: p.messageHash,
      receiptHash: p.receiptHash,
      expiresAt: p.expiresAt,
      settled: null,
    };
  check(p.kind === "update");
  return {
    ...common,
    textHash: digest(p.text),
    linkHash: p.website ? digest(p.website) : null,
    linkChanged: Boolean(p.website && p.website !== lastLink),
  };
}

function replay(bundle, pins, observation, trace) {
  const {
    expectedMint: mint,
    expectedCreator,
    initialFingerprint,
    checkpoint: pin,
  } = pins;
  const { data, count } = historyEnvelope(bundle);
  check(data.mint === mint);
  const { rows } = data;
  const changes = [];
  let first,
    head,
    activeKey,
    activeFingerprint,
    lastLink,
    atPin,
    launch = null;
  for (let i = 0; i < count; i++) {
    const entry = Object.getOwnPropertyDescriptor(rows, i);
    check(entry?.enumerable && Object.hasOwn(entry, "value"));
    const row = shape(
      entry.value,
      ["seq", "record", "hash"],
      ["mint", "proof", "created_at"],
    );
    check(Object.is(row.seq, i) && isDigest(row.hash));
    check(!Object.hasOwn(row, "mint") || row.mint === mint);
    const {
      hash,
      publicKey,
      fingerprint,
      payload: p,
    } = verifyProjectRecord(row.record);
    check(
      hash === row.hash &&
        p.mint === mint &&
        p.previous === (head?.hash ?? null),
    );
    if (i === 0) {
      check(p.kind === "launch" || p.kind === "register");
      check(!expectedCreator || p.wallet === expectedCreator);
      check(!initialFingerprint || fingerprint === initialFingerprint);
      first = {
        kind: p.kind,
        creator: p.wallet,
        firstHash: hash,
        initialFingerprint: fingerprint,
      };
      lastLink = p.website;
      if (p.kind === "launch")
        launch = checkLaunchBinding(
          p,
          fingerprint,
          row.proof,
          observation,
          trace,
        );
    } else {
      check(p.wallet === first.creator && publicKey === activeKey);
      if (pin && i > pin.sequence)
        changes.push(Object.freeze(event(i, hash, p, fingerprint, lastLink)));
      if (p.kind === "update" && p.website) lastLink = p.website;
    }
    activeKey = p.kind === "rotation" ? p.nextKey : publicKey;
    activeFingerprint = p.kind === "rotation" ? p.nextFingerprint : fingerprint;
    head = { hash, fingerprint: activeFingerprint };
    // Capture the verified digest here. Never reread the supplied rows after
    // verification or treat unsigned registry fields as part of the history.
    trace?.hashes?.push(hash);
    if (i === pin?.sequence) atPin = head;
  }
  const current = Object.freeze({
    format,
    mint,
    creator: first.creator,
    initialFingerprint: first.initialFingerprint,
    firstHash: first.firstHash,
    sequence: count - 1,
    headHash: head.hash,
    activeFingerprint,
  });
  const comparison = compare(pin, current, atPin);
  const { status } = comparison;
  return Object.freeze({
    ...comparison,
    mint,
    kind: first.kind,
    creator: first.creator,
    records: count,
    headHash: head.hash,
    initialFingerprint: first.initialFingerprint,
    activeFingerprint,
    creatorPinned: Boolean(expectedCreator || pin?.creator === first.creator),
    initialKeyPinned: Boolean(
      initialFingerprint ||
        pin?.initialFingerprint === first.initialFingerprint,
    ),
    signaturesVerified: true,
    launch,
    checkpoint: status === "shorter" || status === "diverged" ? null : current,
    changes: Object.freeze(status === "advanced" ? changes : []),
    chainStateVerified: false,
    completenessVerified: false,
  });
}

export function verifyProjectHistory(bundle, options) {
  try {
    return replay(bundle, readOptions(options));
  } catch {
    // Neither input nor dependency errors are safe to echo to another tool.
    throw Error("Could not verify project history against the supplied pins.");
  }
}

// Both vectors have already passed funding checks in transaction account
// order. Compare the snapshots without exposing the amounts in the report.
function compareSponsoredBalances(reference, candidate) {
  check(Boolean(reference) === Boolean(candidate));
  if (!reference) return {};
  const differs = (a, b) =>
    a.length !== b.length || a.some((value, i) => value !== b[i]);
  return {
    sponsoredBalances: Object.freeze({
      preChanged: differs(reference[0], candidate[0]),
      postChanged: differs(reference[1], candidate[1]),
    }),
  };
}

// A pin alone cannot distinguish a shorter prefix from a shorter branch.
// Authenticate the original first, then verify the entire candidate before
// disclosing any difference. Neither export supplies its own trust anchor.
export function compareProjectHistories(reference, candidate, options) {
  try {
    const pins = readOptions(options);
    check(Object.hasOwn(pins, "checkpoint"));
    const original = { hashes: [], launch: null };
    const incoming = { hashes: [], launch: null };
    const saved = replay(reference, pins, undefined, original);
    check(saved.status === "unchanged");
    const next = replay(candidate, pins, undefined, incoming);

    const overlap = Math.min(saved.records, next.records);
    let sharedRecords = 0;
    while (
      sharedRecords < overlap &&
      original.hashes[sharedRecords] === incoming.hashes[sharedRecords]
    )
      sharedRecords++;
    const firstDifference =
      sharedRecords < overlap
        ? Object.freeze({
            sequence: sharedRecords,
            referenceHash: original.hashes[sharedRecords],
            candidateHash: incoming.hashes[sharedRecords],
          })
        : null;
    // Only compare claims about the same signed first record. A later
    // signed fork does not change which launch the two exports describe.
    const launchClaims =
      sharedRecords > 0 && original.launch && incoming.launch
        ? Object.freeze({
            reference: original.launch,
            candidate: incoming.launch,
            slotChanged: original.launch.slot !== incoming.launch.slot,
            feeChanged:
              original.launch.feeLamports !== incoming.launch.feeLamports,
            ...compareSponsoredBalances(original.balances, incoming.balances),
            executionVerified: false,
          })
        : null;
    return Object.freeze({
      status: firstDifference ? "diverged" : next.status,
      referenceRecords: saved.records,
      candidateRecords: next.records,
      sharedRecords,
      firstDifference,
      ...(launchClaims ? { launchClaims } : {}),
      chainStateVerified: false,
      completenessVerified: false,
    });
  } catch {
    throw Error(
      "Could not compare signed project histories against the supplied pins.",
    );
  }
}

// A CI check must not learn its trust anchor from the candidate, or hand the
// next job a replacement checkpoint. Only emit fixed labels and counts.
export function checkProjectHistoryPin(bundle, options) {
  try {
    const pins = readOptions(options);
    check(Object.hasOwn(pins, "checkpoint"));
    const report = replay(bundle, pins);
    const changes = {
      updates: 0,
      linkChanges: 0,
      rotations: 0,
      treasuryApprovals: 0,
    };
    for (const change of report.changes) {
      if (change.kind === "update") {
        changes.updates++;
        if (change.linkChanged) changes.linkChanges++;
      } else if (change.kind === "rotation") changes.rotations++;
      else if (change.kind === "treasury") changes.treasuryApprovals++;
      else throw Error();
    }
    return Object.freeze({
      status: report.status,
      allowed: report.status === "unchanged",
      records: report.records,
      pinnedRecords: pins.checkpoint.sequence + 1,
      changes: Object.freeze(changes),
    });
  } catch {
    throw Error("Could not check the signed history against the project pin.");
  }
}

// Check a creator separately from a launch. An older signature remains
// valid even if the corresponding on-chain role has since changed.
export function compareProjectAuthorityObservation(
  bundle,
  options,
  evidence,
  minimumSlot,
) {
  try {
    const history = replay(bundle, readOptions(options));
    check(history.checkpoint !== null);
    return compareCreator(history, evidence, minimumSlot);
  } catch {
    throw Error(
      "Could not compare the signed project with the supplied authority observation.",
    );
  }
}

// The signed tip commits to the chain, but not the unsigned slot, fee or
// sponsored balances. Capture them in the same pass that checks the packet.
// Pins and checkpoints have a fixed field order. Only these bounded, validated
// values are serialized, never the caller's object, metadata or RPC logs.
function observationSnapshot(bundle, options, observation) {
  const pins = readOptions(options);
  const trace = { captureExecution: true, balances: null };
  const history = replay(bundle, pins, observation, trace);
  check(history.checkpoint);
  return {
    inputs: JSON.stringify([
      pins,
      history.checkpoint,
      trace.launch,
      trace.packet,
      trace.balances,
    ]),
    history,
  };
}

// Keep the caller's slot floor and account order fixed across the read. A
// checkpoint can imply the same creator and initial key even when explicit
// pins were removed. Compare the normalized inputs, not just report flags.
export function prepareProjectAuthorityObservation(
  bundle,
  options,
  minimumSlot,
) {
  try {
    check(Number.isSafeInteger(minimumSlot) && minimumSlot > 0);
    const { history, inputs } = observationSnapshot(bundle, options);
    return Object.freeze({
      addresses: projectAuthorityAccounts(history.mint),
      minimumSlot,
      compare(evidence) {
        try {
          const current = observationSnapshot(bundle, options);
          check(current.inputs === inputs);
          return compareCreator(current.history, evidence, minimumSlot);
        } catch {
          throw Error(
            "Could not compare the prepared project authority observation.",
          );
        }
      },
    });
  } catch {
    throw Error(
      "Could not prepare the signed project for authority comparison.",
    );
  }
}

export function prepareProjectLaunchObservation(bundle, options) {
  try {
    const { history, inputs } = observationSnapshot(bundle, options);
    check(history.launch);
    return Object.freeze({
      signature: history.launch.signature,
      compare: (evidence) => matchLaunch(bundle, options, evidence, inputs),
    });
  } catch {
    throw Error("Could not prepare the signed project launch for comparison.");
  }
}

// The caller selects the RPC independently. No URL or RPC result from the
// project export is treated as an independent observation.
export function compareProjectLaunchObservation(bundle, options, evidence) {
  return matchLaunch(bundle, options, evidence);
}

function matchLaunch(bundle, options, evidence, preparedInputs) {
  try {
    const { genesisHash, transaction: raw } = fields(evidence, [
      "genesisHash",
      "transaction",
    ]);
    check(genesisHash === mainnetGenesis);
    const transaction = readProjectExecution(raw);
    let history;
    if (preparedInputs === undefined) {
      history = replay(bundle, readOptions(options), { transaction });
      check(history.launch && history.checkpoint);
    } else {
      const current = observationSnapshot(bundle, options, { transaction });
      check(current.inputs === preparedInputs);
      history = current.history;
    }
    return Object.freeze({
      history,
      signature: history.launch.signature,
      slot: transaction.slot,
      feeLamports: transaction.meta.fee,
      genesisHash,
      transactionMatched: true,
      consensusVerified: false,
    });
  } catch {
    throw Error(
      "Could not match the signed project launch with the supplied mainnet observation.",
    );
  }
}
