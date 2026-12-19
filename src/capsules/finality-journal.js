// Internal Node journal. The caller controls the directory and retains a
// separate head digest. The contents never substitute for signature replay.
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  realpathSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const maxVotes = 262144;
const maxBytes = 8192;
const decoder = new TextDecoder("utf8", { fatal: true, ignoreBOM: true });
const schema = [
  `CREATE TABLE journal_head (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    root TEXT NOT NULL CHECK (length(CAST(root AS BLOB)) = 64),
    count INTEGER NOT NULL CHECK (count BETWEEN 0 AND 262144),
    digest TEXT NOT NULL CHECK (length(CAST(digest AS BLOB)) = 64)
  ) STRICT`,
  `CREATE TABLE journal_votes (
    seq INTEGER PRIMARY KEY CHECK (seq BETWEEN 1 AND 262144),
    payload BLOB NOT NULL CHECK (length(payload) BETWEEN 1 AND 8192),
    digest TEXT NOT NULL CHECK (length(CAST(digest AS BLOB)) = 64)
  ) STRICT`,
];

function requireValid(condition) {
  if (!condition) throw Error("Invalid finality journal.");
}

function chain(previous, index, bytes) {
  const seq = Buffer.alloc(8);
  seq.writeBigUInt64LE(BigInt(index));
  return createHash("sha256")
    .update("qavvi.finality.journal.vote.v1\0")
    .update(Buffer.from(previous, "hex"))
    .update(seq)
    .update(bytes)
    .digest("hex");
}

function pathFor(path) {
  requireValid(
    typeof path === "string" &&
      path &&
      !path.endsWith("/") &&
      !path.includes("\0") &&
      path !== ":memory:" &&
      typeof process.getuid === "function" &&
      constants.O_NOFOLLOW,
  );
  let file = resolve(path);
  if (process.platform === "darwin" && /^\/(tmp|var)\//.test(file))
    file = "/private" + file;
  requireValid(realpathSync(dirname(file)) === dirname(file));
  return file;
}

function identify(file) {
  const stat = lstatSync(file, { bigint: true });
  requireValid(
    stat.isFile() &&
      stat.uid === BigInt(process.getuid()) &&
      stat.nlink === 1n &&
      (stat.mode & 0o777n) === 0o600n,
  );
  return stat;
}

function textBytes(text, limit) {
  requireValid(
    typeof text === "string" &&
      text.length > 0 &&
      text.length <= limit &&
      text.isWellFormed() &&
      Buffer.byteLength(text) <= limit,
  );
  return Buffer.from(text);
}

function headOf(count, digest) {
  return Object.freeze({ count, digest });
}

function checkTables(db) {
  const rows = db
    .prepare("SELECT sql FROM sqlite_schema ORDER BY name LIMIT 3")
    .all();
  requireValid(
    rows.length === schema.length && rows.every((r, i) => r.sql === schema[i]),
  );
  requireValid(db.prepare("PRAGMA quick_check(1)").get().quick_check === "ok");
}

// Existing files always require a retained digest. Accepting a valid longer
// suffix permits recovery after a crash between commit and pin publication.
// No callback may act on a journal until its full retained chain checks out.
export function openFinalityJournal({ path, header, anchor }) {
  let db;
  try {
    const root = createHash("sha256")
      .update("qavvi.finality.journal.root.v1\0")
      .update(textBytes(header, 5 * 1024 * 1024))
      .digest("hex");
    const file = pathFor(path);
    const fresh = anchor === undefined;
    if (fresh) {
      closeSync(
        openSync(
          file,
          constants.O_CREAT |
            constants.O_WRONLY |
            constants.O_EXCL |
            constants.O_NOFOLLOW,
          0o600,
        ),
      );
    } else {
      requireValid(typeof anchor === "string" && /^[0-9a-f]{64}$/.test(anchor));
    }
    const created = identify(file);
    requireValid(fresh ? created.size === 0n : created.size > 0n);
    db = new DatabaseSync(file);
    db.exec(
      "PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000; PRAGMA synchronous=EXTRA; PRAGMA fullfsync=ON;",
    );
    requireValid(
      db.prepare("PRAGMA journal_mode").get().journal_mode === "delete",
    );
    db.exec("BEGIN IMMEDIATE");
    if (fresh) {
      schema.forEach((sql) => db.exec(sql));
      db.prepare("INSERT INTO journal_head VALUES (1, ?, 0, ?)").run(
        root,
        root,
      );
    }
    checkTables(db);
    const meta = db.prepare(
      "SELECT root, count, digest FROM journal_head WHERE id=1",
    );
    const tail = db.prepare(
      "SELECT seq, digest FROM journal_votes ORDER BY seq DESC LIMIT 1",
    );
    const version = db.prepare("PRAGMA data_version");
    const initialVersion = version.get().data_version;
    const rows = db.prepare(
      "SELECT seq,payload,digest FROM journal_votes ORDER BY seq",
    );
    const one = db.prepare(
      "SELECT payload FROM journal_votes WHERE seq=? AND length(payload) BETWEEN 1 AND 8192",
    );
    const insert = db.prepare("INSERT INTO journal_votes VALUES (?,?,?)");
    const update = db.prepare(
      "UPDATE journal_head SET count=?, digest=? WHERE id=1 AND count=? AND digest=?",
    );

    function readChain(onVote) {
      let digest = root;
      let pinned = fresh || root === anchor;
      let count = 0;
      for (const row of rows.iterate()) {
        requireValid(
          row.seq === ++count &&
            count <= maxVotes &&
            row.payload.length > 0 &&
            row.payload.length <= maxBytes,
        );
        digest = chain(digest, count, row.payload);
        requireValid(digest === row.digest);
        if (digest === anchor) pinned = true;
        const text = decoder.decode(row.payload);
        if (onVote) onVote(text, count);
      }
      requireValid(pinned);
      return headOf(count, digest);
    }

    // SQLite data_version catches commits on other connections. Also check
    // the file identity and timestamps to catch raw edits outside SQLite.
    let committed;
    function assertCurrent(head) {
      const stat = identify(file);
      const stored = meta.get();
      const last = tail.get();
      requireValid(
        stat.dev === created.dev &&
          stat.ino === created.ino &&
          (!committed ||
            (stat.size === committed.size &&
              stat.mtimeNs === committed.mtimeNs &&
              stat.ctimeNs === committed.ctimeNs)) &&
          version.get().data_version === initialVersion &&
          stored.root === root &&
          stored.count === head.count &&
          stored.digest === head.digest &&
          (head.count === 0
            ? !last
            : last?.seq === head.count && last.digest === head.digest),
      );
    }
    let current = readChain();
    assertCurrent(current);
    db.exec("COMMIT");
    committed = identify(file);
    let replayed = current.count === 0;
    let closed = false;
    let busy = false;

    function close() {
      if (closed) return;
      if (busy) throw Error("Cannot close a busy finality journal.");
      closed = true;
      db.close();
    }
    function transaction(write, action) {
      if (closed || busy) throw Error("Finality journal is unavailable.");
      busy = true;
      try {
        db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
        assertCurrent(current);
        const value = action();
        db.exec("COMMIT");
        if (write) committed = identify(file);
        return value;
      } catch {
        try {
          db.exec("ROLLBACK");
        } catch {}
        busy = false;
        close();
        throw Error(
          "Finality journal changed or failed. Reopen with a trusted digest.",
        );
      } finally {
        busy = false;
      }
    }

    return Object.freeze({
      replay(fn) {
        if (typeof fn !== "function")
          throw TypeError("Expected a synchronous finality replay callback.");
        let callbackFailure;
        try {
          transaction(false, () => {
            const checked = readChain((text, seq) => {
              try {
                const result = fn(text, seq);
                if (result && typeof result.then === "function") {
                  Promise.resolve(result).catch(() => {});
                  throw TypeError("Replay callback must be synchronous.");
                }
              } catch (error) {
                callbackFailure = { error };
                throw error;
              }
            });
            requireValid(
              checked.count === current.count &&
                checked.digest === current.digest,
            );
          });
        } catch (error) {
          if (callbackFailure) throw callbackFailure.error;
          throw error;
        }
        replayed = true;
      },
      head() {
        return transaction(false, () => current);
      },
      append(text) {
        if (!replayed)
          throw Error("Replay the finality journal before appending.");
        const bytes = textBytes(text, maxBytes);
        requireValid(current.count < maxVotes);
        current = transaction(true, () => {
          const n = current.count + 1;
          const digest = chain(current.digest, n, bytes);
          requireValid(insert.run(n, bytes, digest).changes === 1);
          requireValid(
            update.run(n, digest, current.count, current.digest).changes === 1,
          );
          return headOf(n, digest);
        });
        return current;
      },
      read(sequence) {
        if (!replayed)
          throw Error("Replay the finality journal before reading votes.");
        requireValid(
          Number.isSafeInteger(sequence) &&
            sequence >= 1 &&
            sequence <= current.count,
        );
        return transaction(false, () =>
          decoder.decode(one.get(sequence).payload),
        );
      },
      close,
    });
  } catch (error) {
    if (db) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      db.close();
    }
    if (error?.code === "EEXIST")
      throw Error(
        "Finality journal already exists. Supply a trusted head digest to resume.",
      );
    throw Error(
      "Could not authenticate the finality journal, its header or its retained digest.",
    );
  }
}
