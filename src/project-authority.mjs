// Read-only comparisons for Pump's direct creator and fee-sharing layouts.
// Both accounts must come from one caller-selected getMultipleAccounts read.
import { ed25519 } from "@noble/curves/ed25519.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import bs58 from "bs58";
import { address, fields, findPda, pda } from "./capsules/wire.js";
import { mainnetGenesis } from "./capsules/devnet-rpc.js";
import { pumpProgram, pumpFeesProgram } from "./project-launch.mjs";

const empty = "11111111111111111111111111111111";
const wrappedSol = "So11111111111111111111111111111111111111112";
const curveLengths = new Set([81, 82, 83, 115, 124, 125, 141, 151, 166, 206]);
const pubkey = (bytes, start) => bs58.encode(bytes.subarray(start, start + 32));

function check(ok) {
  if (!ok) throw Error("Invalid Pump account observation.");
}

function derive(mint) {
  const bytes = bs58.decode(address(mint));
  const curve = pda([utf8ToBytes("bonding-curve"), bytes], pumpProgram);
  const config = findPda(
    [utf8ToBytes("sharing-config"), bytes],
    pumpFeesProgram,
  );
  return { curve, config };
}

export function projectAuthorityAccounts(mint) {
  const { curve, config } = derive(mint);
  return Object.freeze([curve, config.address]);
}

// Reject accessors and sparse pairs. Ignore unrelated RPC data such as logs,
// rent, balances and API version. These never contribute to an authority match.
function own(obj, key) {
  const prop = Object.getOwnPropertyDescriptor(obj, key);
  check(prop?.enumerable && Object.hasOwn(prop, "value"));
  return prop.value;
}

function pair(values) {
  check(Array.isArray(values) && values.length === 2);
  return [own(values, 0), own(values, 1)];
}

function decodeAccount(account, expected, program, tag) {
  check(
    own(account, "owner") === program && own(account, "executable") === false,
  );
  if (Object.hasOwn(account, "pubkey"))
    check(own(account, "pubkey") === expected);
  const [text, encoding] = pair(own(account, "data"));
  check(
    encoding === "base64" && typeof text === "string" && text.length <= 1368,
  );
  const raw = atob(text);
  check(btoa(raw) === text && raw.length <= 1024);
  if (Object.hasOwn(account, "space"))
    check(own(account, "space") === raw.length);
  const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
  check(bytesToHex(bytes.subarray(0, 8)) === tag);
  return bytes;
}

// Pump SDK 4.1.0 prefixes plus the observed 206-byte allocation. Reserve
// amounts, fee rates and trailing fields carry no authority in this check.
function decodeCurve(account, curve, mint) {
  const data = decodeAccount(account, curve, pumpProgram, "17b7f83760d8ac60");
  check(curveLengths.has(data.length));
  for (const i of [48, 81, 82, 123, 124])
    if (i < data.length) check(data[i] <= 1);
  const creator = pubkey(data, 49);
  const holderRewards = pda(
    [utf8ToBytes("holder-rewards"), bs58.decode(mint)],
    pumpProgram,
  );
  return {
    creator,
    nativeQuote:
      data.length <= 83 || [empty, wrappedSol].includes(pubkey(data, 83)),
    holderRewards: data[124] === 1 || creator === holderRewards,
  };
}

function decodeSharing(account, config, mint) {
  const data = decodeAccount(
    account,
    config.address,
    pumpFeesProgram,
    "d84a0900388c5d4b",
  );
  const version = data[9];
  check(
    data.length >= 80 &&
      data[8] === config.bump &&
      (version === 1 || version === 2),
  );
  check(data[10] <= 1 && pubkey(data, 11) === mint && data[75] <= 1);
  const view = new DataView(data.buffer);
  const count = view.getUint32(76, true);
  check(
    count >= 1 &&
      count <= 10 &&
      [80 + 34 * count, 420, 1024].includes(data.length),
  );
  const seen = new Set();
  const recipients = [];
  let total = 0;
  for (let i = 0; i < count; i++) {
    const start = 80 + i * 34;
    const recipient = address(pubkey(data, start));
    const bps = view.getUint16(start + 32, true);
    check(bps > 0 && !seen.has(recipient));
    seen.add(recipient);
    total += bps;
    recipients.push(Object.freeze({ address: recipient, bps }));
  }
  check(total === 10_000);
  const admin = pubkey(data, 43);
  return Object.freeze({
    version,
    active: data[10] === 1,
    storedAdmin: admin === empty ? null : admin,
    adminRevoked: data[75] === 1,
    recipients: Object.freeze(recipients),
  });
}

function isSigner(candidate) {
  if (!candidate || candidate === empty) return false;
  try {
    const point = ed25519.Point.fromBytes(bs58.decode(candidate), false);
    return !point.isSmallOrder() && point.isTorsionFree();
  } catch {
    return false;
  }
}

function compareSplit(history, curve, shared, sharing) {
  const recipient = history.launch?.signedFeeRecipient;
  if (!recipient) return "not-declared";
  if (!curve || (shared && !sharing)) return "unavailable";
  if (
    !shared ||
    curve.holderRewards ||
    !curve.nativeQuote ||
    !sharing.active ||
    sharing.version !== 2 ||
    !sharing.adminRevoked ||
    sharing.recipients.length !== 2
  )
    return "mismatch";
  const shares = new Map(sharing.recipients.map((r) => [r.address, r.bps]));
  return shares.get(history.creator) === 9000 && shares.get(recipient) === 1000
    ? "match"
    : "mismatch";
}

// The on-chain admin field can retain the creator address after revocation.
// Receiving a share (even 100%) never establishes a signing role.
function currentRole(curve, shared, sharing) {
  if (!curve) return { reason: "missing-curve" };
  if (curve.holderRewards) return { reason: "holder-rewards" };
  if (shared) {
    if (!sharing) return { reason: "missing-config" };
    if (!sharing.active) return { reason: "paused" };
    if (sharing.version === 1) return { reason: "legacy-locked" };
    if (sharing.adminRevoked) return { reason: "admin-revoked" };
  }
  const candidate = shared ? sharing.storedAdmin : curve.creator;
  if (!isSigner(candidate)) return { reason: "unsupported-authority" };
  return {
    authority: candidate,
    role: shared ? "sharing-admin" : "curve-creator",
  };
}

export function compareCreator(history, evidence, minimumSlot) {
  const { genesisHash, addresses, accounts } = fields(evidence, [
    "genesisHash",
    "addresses",
    "accounts",
  ]);
  check(
    genesisHash === mainnetGenesis &&
      Number.isSafeInteger(minimumSlot) &&
      minimumSlot > 0,
  );
  const slot = own(own(accounts, "context"), "slot");
  check(Number.isSafeInteger(slot) && slot >= minimumSlot);
  const { curve: curveAddress, config } = derive(history.mint);
  const [a, b] = pair(addresses);
  check(a === curveAddress && b === config.address);
  const [curveAccount, configAccount] = pair(own(accounts, "value"));
  const curve =
    curveAccount === null
      ? null
      : decodeCurve(curveAccount, curveAddress, history.mint);
  const shared = curve?.creator === config.address;
  const allocation =
    configAccount === null
      ? null
      : decodeSharing(configAccount, config, history.mint);
  // A detached fee configuration has no bearing on the curve's current creator.
  const sharing = shared ? allocation : null;
  const {
    authority = null,
    role = null,
    reason = null,
  } = currentRole(curve, shared, sharing);
  return Object.freeze({
    history,
    genesisHash,
    slot,
    curveAddress,
    sharingAddress: config.address,
    curveCreator: curve?.creator ?? null,
    authority,
    role,
    reason,
    sharing,
    status:
      authority === null
        ? "unavailable"
        : authority === history.creator
          ? "match"
          : "mismatch",
    signedSplitStatus: compareSplit(history, curve, shared, sharing),
    consensusVerified: false,
  });
}
