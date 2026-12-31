import { createRequire } from "node:module";
import { closeSync, lstatSync, mkdirSync, openSync, realpathSync, rmdirSync, unlinkSync, type BigIntStats } from "node:fs";
import { join, toNamespacedPath } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { ToolRequestError } from "../execution.js";

export function identity(stat: BigIntStats) {
  return stat.dev + ":" + stat.ino;
}

export interface Version {
  id: string;
  modified: string;
  mode: number;
  content: string;
}

export interface Checkpoint {
  name: string;
  parent: string;
  original: Version | null;
  current: Version | null;
  protectedPath: boolean;
  pending?: { next: Version | null; rollback: boolean; first: boolean };
}

function decode(value: unknown): Checkpoint {
  if (typeof value !== "string") throw new ToolRequestError("RECOVERY_REQUIRED");
  const entry = JSON.parse(value) as Checkpoint;
  if (!entry || typeof entry.name !== "string" || typeof entry.parent !== "string" ||
      typeof entry.protectedPath !== "boolean" ||
      (entry.pending !== undefined && (typeof entry.pending?.rollback !== "boolean" ||
        typeof entry.pending.first !== "boolean"))) {
    throw new ToolRequestError("RECOVERY_REQUIRED");
  }
  for (const version of [entry.original, entry.current, ...(entry.pending ? [entry.pending.next] : [])]) {
    if (version !== null && (!version || typeof version.content !== "string" ||
        typeof version.id !== "string" || typeof version.modified !== "string" ||
        !Number.isInteger(version.mode) || version.mode < 0 || version.mode > 0o777)) {
      throw new ToolRequestError("RECOVERY_REQUIRED");
    }
  }
  return entry;
}

export function openJournal(root: string, created: BigIntStats, commit: string, recover: boolean) {
  const directory = root + ".arcbase";
  const file = join(directory, "checkpoints.sqlite");
  if (!recover) {
    mkdirSync(directory, { mode: 0o700 });
    closeSync(openSync(file, "wx", 0o600));
  }
  const folder = lstatSync(directory, { bigint: true });
  const databaseId = identity(lstatSync(file, { bigint: true }));
  const verify = () => {
    const stat = lstatSync(file, { bigint: true });
    if (!folder.isDirectory() || identity(lstatSync(directory, { bigint: true })) !== identity(folder) ||
        identity(stat) !== databaseId || realpathSync.native(file) !== file || !stat.isFile() || stat.nlink !== 1n) {
      throw new ToolRequestError("RECOVERY_REQUIRED");
    }
  };
  verify();
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  const db: DatabaseSync = new DatabaseSync(toNamespacedPath(file));
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE; COMMIT;");
    const owner = JSON.stringify([root, identity(created), commit]);
    if (!recover) {
      db.exec("CREATE TABLE task(owner TEXT); CREATE TABLE changes(name TEXT PRIMARY KEY, entry TEXT NOT NULL)");
      db.prepare("INSERT INTO task VALUES (?)").run(owner);
    }
    if (db.prepare("SELECT owner FROM task").get()?.owner !== owner) throw new ToolRequestError("RECOVERY_REQUIRED");
  } catch (error) {
    db.close();
    throw error;
  }

  return {
    staged: join(directory, "stage.tmp"),
    saved: join(directory, "saved.tmp"),
    verify,
    get(name: string) {
      const row = db.prepare("SELECT entry FROM changes WHERE name = ?").get(name);
      return row && decode(row.entry);
    },
    entries() {
      return db.prepare("SELECT name, entry FROM changes ORDER BY rowid").all().map(row => {
        const entry = decode(row.entry);
        if (row.name !== entry.name) throw new ToolRequestError("RECOVERY_REQUIRED");
        return entry;
      });
    },
    save(entry: Checkpoint) {
      db.prepare("INSERT INTO changes VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET entry = excluded.entry")
        .run(entry.name, JSON.stringify(entry));
    },
    remove(name: string) {
      db.prepare("DELETE FROM changes WHERE name = ?").run(name);
    },
    close(discard: boolean) {
      db.close();
      if (discard) {
        verify();
        const sidecar = file + "-journal";
        if (lstatSync(sidecar, { throwIfNoEntry: false })?.isFile()) unlinkSync(sidecar);
        unlinkSync(file);
        rmdirSync(directory);
      }
    },
  };
}
