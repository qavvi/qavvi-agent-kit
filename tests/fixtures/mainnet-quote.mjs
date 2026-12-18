import assert from "node:assert/strict";
import bs58 from "bs58";
import { TOKEN_PROGRAM_ID } from "../../src/capsules/token.js";

const program = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C";
const genesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const poolKey = "47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4";
const configKey = "BgxH5ifebqHDuiADWKhLjXGP5hWZeZLoCdmeWJLkRqLP";
const wsol = "So11111111111111111111111111111111111111112";
const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const vault0 = "9tAoQUNB1wKnBSUyc6ukg2pWbeofZJVHxur2UaRBZNZc";
const vault1 = "BArWLNarRzS7N1GCwBjNgVnC4866c8oJNRqhb5axf6y4";
const authority = "GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL";
const observation = "AwXcFysn5vntDyiGo9hXDhTMFSg2in7hxj8ED51oZgqo";

// Public mainnet addresses and synthetic reserves. No network or wallet.
export function mainnetQuoteFixture() {
  const rows = new Map();
  function account(key, size, owner = program) {
    const data = Buffer.alloc(size);
    rows.set(key, { data, owner, space: size, executable: false });
    return data;
  }
  const pool = account(poolKey, 637);
  pool.set([247, 237, 227, 245, 215, 195, 222, 70]);
  for (const [offset, key] of [
    [8, configKey],
    [72, vault0],
    [104, vault1],
    [168, wsol],
    [200, usdc],
    [232, TOKEN_PROGRAM_ID],
    [264, TOKEN_PROGRAM_ID],
    [296, observation],
  ])
    pool.set(bs58.decode(key), offset);
  pool.set([253, 0, 9, 9, 6], 328);
  for (const offset of [341, 357, 397]) {
    pool.writeBigUInt64LE(1_000_000n, offset);
    pool.writeBigUInt64LE(2_000_000n, offset + 8);
  }
  const config = account(configKey, 236);
  config.set([218, 244, 33, 104, 203, 203, 43, 111, 254, 0, 5, 0]);
  config.writeBigUInt64LE(3000n, 12);
  const oracle = account(observation, 4075);
  oracle.set([122, 174, 197, 53, 129, 9, 165, 132]);
  oracle.set(bs58.decode(poolKey), 11);
  account(wsol, 82, TOKEN_PROGRAM_ID).set([9, 1], 44);
  account(usdc, 82, TOKEN_PROGRAM_ID).set([6, 1], 44);
  for (const [key, mint, balance] of [
    [vault0, wsol, 2_003_000_000n],
    [vault1, usdc, 126_000_000n],
  ]) {
    const data = account(key, 165, TOKEN_PROGRAM_ID);
    data.set(bs58.decode(mint));
    data.set(bs58.decode(authority), 32);
    data.writeBigUInt64LE(balance, 64);
    data[108] = 1;
    if (mint === wsol) {
      data[109] = 1;
      data.writeBigUInt64LE(754475n, 113);
    }
  }
  const calls = [];
  const fetch = async (url, init) => {
    assert.equal(url, "https://api.mainnet-beta.solana.com");
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    const { method, params, id } = JSON.parse(init.body);
    calls.push(method);
    const reply = (result) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "getGenesisHash") {
      assert.deepEqual(params, []);
      return reply(genesis);
    }
    assert.equal(method, "getMultipleAccounts");
    assert.deepEqual(params, [
      [...rows.keys()].sort(),
      { commitment: "confirmed", encoding: "base64" },
    ]);
    return reply({
      context: { slot: 100 },
      value: params[0].map((key) => {
        const row = rows.get(key);
        return { ...row, data: [row.data.toString("base64"), "base64"] };
      }),
    });
  };
  return { fetch, calls, rows, pool, config, vault0, vault1, usdc };
}
