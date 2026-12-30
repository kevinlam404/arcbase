import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

interface Owner {
  sessionId: string;
  processId: string;
  image: string;
  graceMs: number;
}

export function ownershipRecords(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory()) throw new Error("Invalid container state directory");
  return readdirSync(directory).filter(file => file.endsWith(".sqlite") && uuid.test(file.slice(0, -7)))
    .map(file => file.slice(0, -7));
}

function lock(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("Invalid container record");
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE; COMMIT");
    return db;
  } catch (error) {
    db.close();
    if (error instanceof Error && "errcode" in error && error.errcode === 5) return;
    throw error;
  }
}

function pendingAcknowledgement(db: DatabaseSync, resolved: boolean) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='waiter'").get()) return false;
  const row = db.prepare("SELECT pid, confirmed FROM waiter").get();
  const pid = row?.pid;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || row?.confirmed !== Number(resolved)) {
    throw new Error("Invalid cleanup waiter");
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
    throw error;
  }
}

function removeRecord(path: string) {
  try {
    unlinkSync(path);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
}

export function acknowledgeCleanup(directory: string, processId: string, sessionId: string) {
  const path = join(directory, processId + ".sqlite");
  let confirmed = false;
  try {
    const db = lock(path);
    if (!db) return false;
    try {
      if (db.prepare("SELECT 1 FROM ownership").get()) return false;
      if (!db.prepare("SELECT 1 FROM waiter WHERE confirmed=1 AND pid=? AND processId=? AND sessionId=?")
        .get(process.pid, processId, sessionId)) return false;
      db.exec("DROP TABLE waiter");
      confirmed = true;
    } finally {
      db.close();
    }
    removeRecord(path);
  } catch {
    return confirmed;
  }
  return true;
}

function lease(db: DatabaseSync, path: string, owner: Owner, containerId: string | null) {
  return {
    ...owner,
    containerId,
    name: "arcbase-" + owner.processId,
    labels: {
      "dev.arcbase.managed": "v1",
      "dev.arcbase.session": owner.sessionId,
      "dev.arcbase.process": owner.processId,
    },
    bind(id: string) {
      if (!/^[a-f0-9]{64}$/.test(id) || (containerId && containerId !== id)) throw new Error("Invalid container ID");
      db.prepare("UPDATE ownership SET containerId = ?").run(id);
      containerId = id;
      this.containerId = id;
    },
    close(resolved: boolean | "await-recovery") {
      let remove = false;
      try {
        if (resolved === "await-recovery") {
          db.exec("BEGIN; CREATE TABLE waiter(pid INTEGER, processId TEXT, sessionId TEXT, confirmed INTEGER) STRICT");
          db.prepare("INSERT INTO waiter VALUES (?, ?, ?, 0)").run(process.pid, owner.processId, owner.sessionId);
          db.exec("COMMIT");
        } else if (resolved) {
          remove = !pendingAcknowledgement(db, false);
          db.exec("BEGIN; DELETE FROM ownership");
          if (!remove) db.exec("UPDATE waiter SET confirmed=1");
          else db.exec("DROP TABLE IF EXISTS waiter");
          db.exec("COMMIT");
        }
      } finally {
        db.close();
      }
      if (remove) removeRecord(path);
    },
  };
}

export type ContainerLease = ReturnType<typeof lease>;

const createOwnership = "CREATE TABLE ownership(sessionId TEXT, image TEXT, graceMs INTEGER, containerId TEXT) STRICT";

export function reserveContainer(directory: string, owner: Owner) {
  const path = join(directory, owner.processId + ".sqlite");
  closeSync(openSync(path, "wx", 0o600));
  const db = lock(path);
  if (!db) throw new Error("Container record busy");
  try {
    db.exec("BEGIN EXCLUSIVE");
    db.exec(createOwnership);
    db.prepare("INSERT INTO ownership VALUES (?, ?, ?, NULL)").run(owner.sessionId, owner.image, owner.graceMs);
    db.exec("COMMIT");
    return lease(db, path, owner, null);
  } catch (error) {
    db.close();
    throw error;
  }
}

export function reclaimContainer(directory: string, processId: string) {
  const path = join(directory, processId + ".sqlite");
  const db = lock(path);
  if (!db) return db;
  let closed = false;
  try {
    if (db.prepare("PRAGMA schema_version").get()?.schema_version === 0 &&
        !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
      return {
        name: "arcbase-" + processId,
        close(missing: boolean) {
          try {
            if (missing) db.exec(createOwnership);
          } finally {
            db.close();
          }
          if (missing) removeRecord(path);
        },
      };
    }
    const row = db.prepare("SELECT * FROM ownership").get();
    if (!row) {
      const remove = !pendingAcknowledgement(db, true);
      db.close();
      closed = true;
      if (remove) removeRecord(path);
      return null;
    }
    const { sessionId, image, graceMs, containerId } = row;
    if (typeof sessionId !== "string" || !uuid.test(sessionId) ||
        typeof image !== "string" || !/^sha256:[a-f0-9]{64}$/.test(image) ||
        typeof graceMs !== "number" || !Number.isSafeInteger(graceMs) || graceMs < 1 || graceMs > 60000 ||
        !(containerId === null || (typeof containerId === "string" && /^[a-f0-9]{64}$/.test(containerId)))) {
      throw new Error("Invalid container ownership");
    }
    return lease(db, path, { sessionId, processId, image, graceMs }, containerId);
  } catch (error) {
    if (!closed) db.close();
    throw error;
  }
}
