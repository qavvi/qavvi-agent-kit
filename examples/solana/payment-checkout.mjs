// Node.js 24 example. Pass an exclusively managed SQLite DatabaseSync connection.
// Authenticate and authorize each operation against the order's owner in your app.
// Protect this database as private data. Never log or persist the review here.
import { randomBytes } from "node:crypto";
import { createTransferMessage } from "../../src/capsules/solana.js";
import { claimMainnetPayment } from "../../src/capsules/payment.js";
import {
  mainnetBlockhash,
  mainnetGenesis,
  mainnetSettlementRpc,
} from "../../src/capsules/devnet-rpc.js";

export function checkoutStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS qavvi_orders (
      id TEXT PRIMARY KEY NOT NULL,
      sender TEXT NOT NULL, recipient TEXT NOT NULL,
      lamports TEXT NOT NULL, max_fee TEXT NOT NULL,
      message BLOB NOT NULL UNIQUE, challenge TEXT NOT NULL UNIQUE,
      issued_slot INTEGER NOT NULL, sign_by INTEGER NOT NULL,
      settle_by INTEGER NOT NULL, consumed_at INTEGER,
      signature TEXT UNIQUE, settled_slot INTEGER
    ) STRICT
  `);
  const insert = db.prepare(`INSERT INTO qavvi_orders
    (id, sender, recipient, lamports, max_fee, message, challenge, issued_slot, sign_by, settle_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const consumeOnce = db.prepare(`UPDATE qavvi_orders SET consumed_at = ?
    WHERE id = ? AND challenge = ? AND sign_by > ?
      AND consumed_at IS NULL AND signature IS NULL`);
  const open = db.prepare(`SELECT * FROM qavvi_orders WHERE id = ?
    AND consumed_at IS NOT NULL AND signature IS NULL AND settle_by > ?`);
  const status = db.prepare(
    "SELECT signature, settled_slot FROM qavvi_orders WHERE id = ?",
  );
  // Marking this order paid is the only credit. Use a transactional outbox if
  // fulfillment also needs to notify another service.
  const pay =
    db.prepare(`UPDATE qavvi_orders SET signature = ?, settled_slot = ?
    WHERE id = ? AND challenge = ? AND message = ?
      AND sender = ? AND recipient = ? AND lamports = ? AND max_fee = ?
      AND consumed_at IS NOT NULL AND signature IS NULL AND settle_by > ?
      AND ? > issued_slot AND ? <= issued_slot + 300`);

  // Resolve the price and destination from trusted server data. Issue once.
  async function issue(id, { sender, recipient, lamports }) {
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id))
      throw Error("Invalid order ID.");
    if ((await mainnetSettlementRpc("getGenesisHash", [])) !== mainnetGenesis)
      throw Error("Unexpected Solana network.");
    const block = await mainnetBlockhash();
    const slot = block?.context?.slot;
    if (!Number.isSafeInteger(slot) || slot <= 0)
      throw Error("Missing mainnet slot.");
    const message = createTransferMessage({
      sender,
      recipient,
      lamports,
      recentBlockhash: block.value.blockhash,
      format: "v0",
    });
    const challenge = randomBytes(32).toString("hex");
    const maxFeeLamports = "5000";
    const now = Date.now();
    insert.run(
      id,
      sender,
      recipient,
      lamports,
      maxFeeLamports,
      message,
      challenge,
      slot,
      now + 60000,
      now + 300000,
    );
    return {
      payment: { message, sender, recipient, lamports, challenge },
      maxFeeLamports,
    };
  }

  function consume(id, challenge, expiresAt) {
    const now = Date.now();
    return (
      typeof challenge === "string" &&
      Number.isSafeInteger(expiresAt) &&
      expiresAt > now &&
      consumeOnce.run(now, id, challenge, now).changes === 1
    );
  }

  async function settle(id, { signature, review }) {
    const order = open.get(id, Date.now());
    if (!order) throw Error("No pending payment for this order.");
    return claimMainnetPayment({
      review,
      expectedSignature: signature,
      expectedChallenge: order.challenge,
      expectedMessage: order.message,
      sender: order.sender,
      recipient: order.recipient,
      lamports: order.lamports,
      maxFeeLamports: order.max_fee,
      claim(payment) {
        const { slot } = payment;
        return (
          pay.run(
            payment.signature,
            slot,
            id,
            payment.challenge,
            order.message,
            payment.sender,
            payment.recipient,
            payment.lamports,
            order.max_fee,
            Date.now(),
            slot,
            slot,
          ).changes === 1
        );
      },
    });
  }

  // Read before any recovery action after a timeout. Reconcile late payments
  // manually. Never charge the customer a second time on an ambiguous result.
  return { issue, consume, settle, status: (id) => status.get(id) };
}
