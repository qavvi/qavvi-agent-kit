import { createHash, randomBytes } from "node:crypto";
import { closeSync, lstatSync, openSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";

const lifetime = 90_000;
const digest = (value) => createHash("sha256").update(value).digest("hex");

// SQLite also creates journal files here. Require a trusted local directory
// and create the database owner-only before SQLite first opens it.
function checkFile(path) {
  if (!process.getuid || typeof path !== "string" || !isAbsolute(path))
    throw Error("Use an absolute POSIX path for the Capsule store.");
  const dir = lstatSync(dirname(path));
  if (
    !dir.isDirectory() ||
    dir.uid !== process.getuid() ||
    (dir.mode & 0o077) !== 0
  )
    throw Error("Use a private, owner-only Capsule directory.");
  try {
    closeSync(openSync(path, "wx", 0o600));
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const file = lstatSync(path);
  if (
    !file.isFile() ||
    file.nlink !== 1 ||
    file.uid !== process.getuid() ||
    (file.mode & 0o777) !== 0o600
  )
    throw Error("Unsafe Capsule database file.");
}

// One file per trust boundary. Every verifier must use the same live file.
// A database error must stop the handoff. Never fall back to in-memory state.
export function openCapsuleStore(path) {
  checkFile(path);
  const db = new DatabaseSync(path);
  let prune, insert, claim;
  try {
    db.exec(`
      PRAGMA busy_timeout = 1000;
      PRAGMA trusted_schema = OFF;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS capsule_challenges (
        digest TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS capsule_expiry ON capsule_challenges(expires_at);
    `);
    prune = db.prepare("DELETE FROM capsule_challenges WHERE expires_at <= ?");
    insert = db.prepare("INSERT INTO capsule_challenges VALUES (?, ?)");
    claim = db.prepare(
      `DELETE FROM capsule_challenges
       WHERE digest = ? AND expires_at > ? AND expires_at <= ?
       RETURNING expires_at`,
    );
  } catch (error) {
    db.close();
    throw error;
  }

  // Acquire the write lock before reading the clock so waiting for another
  // verifier cannot extend a review. Return success only after durable commit.
  function transaction(run) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = run(Date.now());
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  let closed = false;
  return Object.freeze({
    issue() {
      const challenge = randomBytes(32).toString("hex");
      return transaction((now) => {
        prune.run(now);
        insert.run(digest(challenge), now + lifetime);
        return challenge;
      });
    },
    consume(challenge, expiresAt) {
      if (
        typeof challenge !== "string" ||
        !/^[0-9a-f]{64}$/.test(challenge) ||
        !Number.isSafeInteger(expiresAt) ||
        expiresAt <= Date.now()
      )
        return false;
      const claimed = transaction(
        (now) =>
          expiresAt > now && claim.get(digest(challenge), now, now + lifetime),
      );
      // If commit outlived either deadline, burn the claim and refuse it.
      return Boolean(
        claimed && Date.now() < Math.min(expiresAt, claimed.expires_at),
      );
    },
    close() {
      if (closed) return;
      db.close();
      closed = true;
    },
  });
}
