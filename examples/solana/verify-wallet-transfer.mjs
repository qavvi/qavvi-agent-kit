// Read only. Neither the private review nor a wallet key belongs in an RPC request.
import { readFileSync, statSync } from "node:fs";
import { edgenetReadRpc } from "../../src/capsules/devnet-rpc.js";
import {
  edgenetGenesis,
  inspectEdgenetTransfer,
} from "../../src/capsules/edgenet.js";
import { verifyEdgenetSettlement } from "../../src/capsules/edgenet-settlement.js";
import { verifyWithQavvi } from "../../src/capsules/edgenet-review.js";

const [id, file] = process.argv.slice(2);
if (!/^[a-f0-9]{64}$/.test(id ?? "") || process.argv.length > 4) {
  console.error(
    "Usage: node examples/solana/verify-wallet-transfer.mjs TRANSACTION_ID [PRIVATE_REVIEW.json]",
  );
  process.exitCode = 2;
} else {
  let stage = "Edgenet settlement";
  try {
    const record = await edgenetReadRpc(globalThis.fetch, "getTransaction", [
      id,
      {
        commitment: "finalized",
        encoding: "base64",
        maxSupportedTransactionVersion: 2,
      },
    ]);
    const wire = Uint8Array.from(atob(record.transaction[0]), (c) =>
      c.charCodeAt(0),
    );
    const { sender, recipient, transactionId, lamports } =
      inspectEdgenetTransfer(wire);
    if (id !== transactionId) throw Error();
    const { slot, feeLamports, feePayerScheme, finalized } =
      await verifyEdgenetSettlement({
        transactionId,
        wire,
        sender,
        recipient,
        lamports,
      });
    console.log(
      JSON.stringify({
        transactionId,
        slot,
        sender,
        recipient,
        lamports,
        feeLamports,
        feePayerScheme,
        finalized,
      }),
    );
    if (file !== undefined) {
      stage = "Private hardware review";
      const info = statSync(file);
      if (!info.isFile() || info.size > 1024 * 1024) throw Error();
      const packet = JSON.parse(readFileSync(file, "utf8"));
      const message = wire.slice(0, 164);
      if (
        packet?.format !== "qavvi.edgenet.private-review.v1" ||
        Object.keys(packet).sort().join(",") !== "format,message,review" ||
        packet.message !== btoa(String.fromCharCode(...message))
      )
        throw Error();
      const { workerPin, receiptSha256, scope, hardwareVerified } =
        await verifyWithQavvi({
          message,
          policy: {
            genesisHash: edgenetGenesis,
            sender,
            recipient,
            maxLamports: lamports,
          },
          review: packet.review,
        });
      console.log(
        JSON.stringify({ workerPin, receiptSha256, scope, hardwareVerified }),
      );
    }
  } catch {
    // File paths, private openings and exceptions may contain sensitive data.
    console.error(
      stage + " verification failed. Check the ID, inputs and connectivity.",
    );
    process.exitCode = 1;
  }
}
