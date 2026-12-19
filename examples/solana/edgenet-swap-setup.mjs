// Public reconstruction of the disposable pilot setup. No keys or network.
import bs58 from "bs58";
import {
  associatedTokenAddress,
  TOKEN_PROGRAM_ID,
} from "../../src/capsules/token.js";

export const ataProgram = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const system = "11111111111111111111111111111111";
export const faucet = 10_000_000;
export const mintRent = 1_461_600;
export const tokenRent = 2_039_280;
export const buyerStart = 2_000_000;
export const sellerStart = 1_000_000;
export const trade = Object.freeze({
  lamports: "1000000",
  tokenAmount: "1000000",
  decimals: 6,
});

function u64(value) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
}

// The mint itself signs account creation alongside the disposable sponsor.
// Create, initialize, issue exactly one unit and revoke minting atomically.
// All account, instruction and data lengths here fit in one shortvec byte.
export function buildSetup({ sponsor, buyer, seller, mint }, blockhash) {
  const keys = [
    sponsor,
    mint,
    buyer,
    seller,
    associatedTokenAddress(seller, mint),
    associatedTokenAddress(buyer, mint),
    system,
    TOKEN_PROGRAM_ID,
    ataProgram,
  ];
  const instruction = (program, accounts, ...parts) => {
    const data = Buffer.concat(parts);
    if (data.length >= 128) throw Error("Unexpected setup length.");
    return Buffer.concat([
      Buffer.of(program, accounts.length, ...accounts, data.length),
      data,
    ]);
  };
  const fund = (index, value) =>
    instruction(6, [0, index], Buffer.of(2, 0, 0, 0), u64(value));
  return Buffer.concat([
    Buffer.of(2, 0, 3, keys.length),
    ...keys.map((key) => bs58.decode(key)),
    bs58.decode(blockhash),
    Buffer.of(8),
    fund(2, buyerStart),
    fund(3, sellerStart),
    instruction(
      6,
      [0, 1],
      Buffer.alloc(4),
      u64(mintRent),
      u64(82),
      bs58.decode(TOKEN_PROGRAM_ID),
    ),
    instruction(
      7,
      [1],
      Buffer.of(20, trade.decimals),
      bs58.decode(sponsor),
      Buffer.of(0),
    ),
    instruction(8, [0, 4, 3, 1, 6, 7], Buffer.of(0)),
    instruction(8, [0, 5, 2, 1, 6, 7], Buffer.of(0)),
    instruction(7, [1, 4, 0], Buffer.of(7), u64(trade.tokenAmount)),
    instruction(7, [1, 0], Buffer.of(6, 0, 0)),
  ]);
}
