import { createRequire } from "node:module";
import bs58 from "bs58";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { deriveMlDsa44Address } from "../../../src/capsules/typed-signers.js";

// Share the isolated experimental SDK lockfile. Neither SDK ships in Capsules.
const sdk = createRequire(new URL("../wallet-lab/package.json", import.meta.url));
export const kit = sdk("@solana/kit");
export const web3 = sdk("@solana/web3.js");
export const programAddress = "7v9FqAs6c9qeobG8tPzUo8RnqbYHFmN1DoZ8TM8rZrhD";
const system = "11111111111111111111111111111111";
const channelBytes = Buffer.alloc(32, 13);
export const channel = bs58.encode(channelBytes);
export const context = Buffer.concat([
  Buffer.from("solana-payment-channels:voucher:v1"),
  bs58.decode(programAddress),
]);

// Public fixture seeds only. Use deterministic signing for repeatable wire hashes.
function testSigner(seed) {
  const { publicKey, secretKey } = ml_dsa44.keygen(new Uint8Array(32).fill(seed));
  const { address, bump } = deriveMlDsa44Address(publicKey);
  function sign(bytes, context) {
    return ml_dsa44.sign(bytes, secretKey, { context, extraEntropy: false });
  }
  return {
    address, publicKey,
    voucher: message => Buffer.concat([message, Buffer.of(1), sign(message, context)]),
    entry: message => Buffer.concat([Buffer.of(1, bump), publicKey, sign(message, bs58.decode(address))]),
  };
}

export const client = testSigner(1);
export const operator = testSigner(2);
export const payee = testSigner(3);
export const sponsor = testSigner(4);
async function pda(label, ...values) {
  const seeds = [Buffer.from(label), ...values];
  return (await kit.getProgramDerivedAddress({ programAddress, seeds }))[0];
}
function amount(value) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(value);
  return bytes;
}

// Match the Rust fixture's channel, deposit of 100, ceiling of 80 and clock of 10,000.
const ceiling = amount(80n);
const expires = amount(10120n);
const operatorBytes = bs58.decode(operator.address);
export const receipt = await pda("metered_cap", channelBytes, operatorBytes, ceiling, expires);
const clientKey = await pda("signer-key", bs58.decode(client.address));
const operatorKey = await pda("signer-key", operatorBytes);
export const cap = client.voucher(Buffer.concat([
  Buffer.of(0x56, 3), channelBytes, ceiling, expires, operatorBytes,
]));
export const claim = operator.voucher(Buffer.concat([
  Buffer.of(0x56, 4), channelBytes, amount(80n), amount(0n),
]));

const { READONLY, WRITABLE, WRITABLE_SIGNER, READONLY_SIGNER } = kit.AccountRole;
const account = (address, role = READONLY) => ({ address, role });
const instruction = (accounts, ...parts) => ({ programAddress, accounts, data: Buffer.concat(parts) });
const store = instruction([
  account(payee.address, WRITABLE_SIGNER), account(channel), account(clientKey),
  account(receipt, WRITABLE), account(system),
], Buffer.of(17), cap);
const close = instruction([
  account(channel), account(receipt, WRITABLE), account(payee.address, WRITABLE),
], Buffer.of(18));
function settle(inline, seal) {
  const accounts = [account(channel, WRITABLE), account(inline ? clientKey : receipt), account(operatorKey)];
  if (seal) accounts.unshift(account(payee.address, READONLY_SIGNER));
  const header = Buffer.of(seal ? 4 : 14, (seal ? 2 : 0) + Number(inline));
  return instruction(accounts, header, ...(inline ? [cap, claim] : [claim]));
}

const inline = settle(true, false);
const cached = settle(false, false);
const sealInline = settle(true, true);
const sealCached = settle(false, true);
export const cases = {
  inline: [inline], store: [store], cached: [cached], close: [close],
  cached_close: [cached, close], store_cached: [store, cached],
  store_cached_close: [store, cached, close],
  seal_inline: [sealInline], seal_cached: [sealCached],
  store_distinct_rent_payer: [store],
  seal_cached_distinct_payee: [sealCached],
  seal_inline_distinct_payee: [sealInline],
  seal_cached_close: [sealCached, close],
  seal_cached_close_distinct_payee: [sealCached, close],
};

export function build(instructions, sponsored) {
  const signers = sponsored ? [sponsor, payee] : [payee];
  const compiled = kit.compileTransactionMessage({
    version: 2,
    feePayer: { address: signers[0].address },
    lifetimeConstraint: { blockhash: system, lastValidBlockHeight: 0n },
    config: { computeUnitLimit: 1_400_000, loadedAccountsDataSizeLimit: 1_048_576 },
    instructions,
  });
  const messageBytes = kit.getCompiledTransactionMessageEncoder().encode(compiled);
  const signatures = Object.fromEntries(signers.map(s => [s.address, s.entry(messageBytes)]));
  const wire = kit.getTransactionEncoder().encode({ messageBytes, signatures });
  return { wire, signers };
}
