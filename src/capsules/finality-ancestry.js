// Draft SIMD-0772, "Reporting finality across epochs". Parent coordinates
// come from the final leaf of Agave's double Merkle tree.
// The direct proof authenticates the first child.
import { block, verifierFromBundle } from "./finality-core.js";
import { computeBlockCommitment } from "./finality-inclusion.js";
import { fields } from "./wire.js";

const commitmentFields = ["parentSlot", "parentBlockId", "fecRoots"];
const linkFields = ["slot", "blockId", ...commitmentFields];

function check(ok, message) {
  if (!ok) throw Error(message);
}

function list(value, max) {
  check(
    Array.isArray(value) &&
      value.length > 0 &&
      value.length <= max &&
      Reflect.ownKeys(value).length === value.length + 1,
    "Expected a bounded, nonempty ancestry array.",
  );
  return value.length;
}

// Assembly only. The caller cannot learn a child's slot from this root.
// As in Agave a2d9036, outer joins use the first 20 bytes of each FEC root.
export function deriveParentCommitment(input) {
  const { parentSlot, parentBlockId, fecRoots } = fields(
    input,
    commitmentFields,
  );
  list(fecRoots, 1024);
  return computeBlockCommitment(parentSlot, parentBlockId, fecRoots).blockId;
}

function readPath(links) {
  const length = list(links, 65536);
  let total = 0;
  const path = [];
  for (let i = 0; i < length; i++) {
    const row = Object.getOwnPropertyDescriptor(links, i)?.value;
    const { slot, blockId, parentSlot, parentBlockId, fecRoots } = fields(
      row,
      linkFields,
    );
    total += list(fecRoots, 1024);
    check(total <= 262144, "Too many FEC roots in ancestry proof.");
    const child = block({ slot, blockId });
    const parent = block({ slot: parentSlot, blockId: parentBlockId });
    const root = computeBlockCommitment(
      parent.slot,
      parent.blockId,
      fecRoots,
    ).blockId;
    check(
      root === child.blockId,
      "Parent commitment differs from the child block ID.",
    );
    path.push({ child, parent });
  }
  return path;
}

export async function verifyFinalityAncestry(input) {
  const { trust, target, descendant, bundle, links } = fields(input, [
    "trust",
    "target",
    "descendant",
    "bundle",
    "links",
  ]);
  const requested = block(target);
  const anchor = block(descendant);
  const verifier = verifierFromBundle(bundle, trust);
  // Authenticate stake, epoch continuity and the exact anchor before hashing
  // links. Finish reading all caller-owned evidence before the first await.
  verifier.verifyBlock(anchor);
  // This profile only reports inside the independently trusted interval.
  // Strict descent through the exact target keeps every parent in range.
  check(
    BigInt(requested.slot) >= BigInt(trust.activationSlot),
    "Ancestor predates the trusted voting activation slot.",
  );
  const path = readPath(links);
  let used = 0;
  const result = await verifier.verifyAncestor(requested, anchor, (child) => {
    const link = path[used++];
    check(
      link &&
        link.child.slot === child.slot &&
        link.child.blockId === child.blockId,
      "Missing or mismatched ancestry child.",
    );
    return link.parent;
  });
  // verifyAncestor requires strict slot descent, exact target identity, and
  // agreement with every authenticated direct proof in the covered interval.
  check(used === path.length, "Unused parent commitments after target.");
  return result;
}
