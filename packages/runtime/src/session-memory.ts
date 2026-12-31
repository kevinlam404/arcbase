import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, resolve, toNamespacedPath } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { LoadedHarness, MemoryEntry } from "@arcbase/core";
import type { HistorySummary, MemoryCandidate, SummarySlot } from "./compaction.js";
import type { ContextPart } from "./context.js";
import { taskTextError } from "./injection.js";

export interface SessionMemoryOptions {
  readonly databasePath: string;
  readonly sessionId: string;
}

export interface MemoryWriteReview {
  readonly verify: (candidate: MemoryCandidate) => boolean;
  readonly approve?: (entries: readonly SessionMemoryEntry[]) => boolean;
  readonly resolveConflict?: (existing: SessionMemoryEntry, incoming: SessionMemoryEntry) => MemoryConflictResolution | undefined;
}

export type MemoryConflictResolution = "keep-both" | "replace";

export interface SessionMemoryEntry extends MemoryEntry {
  readonly scope: "session";
  readonly type: "episodic";
  readonly slot: SummarySlot;
  readonly lastVerifiedAt: string;
}

export interface SessionMemory {
  readonly sessionId: string;
  save(candidates: readonly MemoryCandidate[], review: MemoryWriteReview): void;
  list(slot?: SummarySlot): readonly SessionMemoryEntry[];
  read(id: string): SessionMemoryEntry | undefined;
  resolveConflict(
    existingId: string, incomingId: string, resolution: MemoryConflictResolution, approve?: MemoryWriteReview["approve"],
  ): void;
}

interface ReviewedConflicts {
  readonly compatible: Set<string>;
  readonly superseded: Set<string>;
}

const millisecondsPerDay = 86_400_000;
const resumeSlots = new Set<SummarySlot>(["objective", "decision", "issue", "next"]);
const require = createRequire(import.meta.url);

export function validSessionMemoryOptions(options: SessionMemoryOptions) {
  return options !== null && typeof options === "object" &&
    typeof options.databasePath === "string" && isAbsolute(options.databasePath) && !options.databasePath.includes("\0") &&
    typeof options.sessionId === "string" && options.sessionId.length <= 256 && !options.sessionId.includes("\0") &&
    !taskTextError(options.sessionId, true);
}

export function createSessionMemory(harness: LoadedHarness, options: SessionMemoryOptions) {
  const policy = structuredClone(harness.memory.scopes.session);
  if (!policy.enabled) return undefined;
  const { sessionId } = options;
  const databasePath = resolve(options.databasePath);
  const namespace = JSON.stringify([harness.manifest.id, sessionId]);
  const eligible = new WeakSet<MemoryCandidate>();
  const { allowedTypes, writeMode, retention } = policy;
  const { maxEntries, maxEntryBytes, maxAgeDays } = retention;
  const { onConflict, pruneExpired } = harness.memory.maintenance;
  const retrieval = structuredClone(harness.memory.retrieval.filter(rule => rule.scope === "session" && rule.loadIndexAtSessionStart));
  const oldestAllowed = (now: number) => maxAgeDays === undefined ? 0 : now - maxAgeDays * millisecondsPerDay;
  const contextReferences = new WeakMap<ContextPart, string>();

  function withDatabase<T>(write: boolean, run: (db: DatabaseSync) => T, missing: T): T {
    let stat = lstatSync(databasePath, { throwIfNoEntry: false });
    if (!stat && !write) return missing;
    if (!stat) {
      try {
        closeSync(openSync(databasePath, "wx", 0o600));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      stat = lstatSync(databasePath);
    }
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Expected a regular session memory database.");
    const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
    const db = new DatabaseSync(toNamespacedPath(databasePath), { readOnly: !write });
    try {
      db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=3000;");
      if (write) {
        db.exec("PRAGMA synchronous=FULL;");
        db.exec(`CREATE TABLE IF NOT EXISTS session_memory (
          namespace TEXT NOT NULL,
          id TEXT NOT NULL,
          slot TEXT NOT NULL,
          written_at INTEGER NOT NULL,
          expires_at INTEGER,
          entry TEXT NOT NULL,
          UNIQUE(namespace, id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS session_memory_recent ON session_memory(namespace, written_at DESC);
        CREATE TABLE IF NOT EXISTS session_memory_reviews (
          namespace TEXT NOT NULL,
          existing TEXT NOT NULL,
          incoming TEXT NOT NULL,
          resolution TEXT NOT NULL CHECK (resolution IN ('keep-both', 'replace')),
          PRIMARY KEY(namespace, existing, incoming)
        ) STRICT;`);
      } else if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'session_memory'").get()) {
        return missing;
      }
      return run(db);
    } finally {
      db.close();
    }
  }

  function decode(value: unknown, id: unknown, slot: unknown): SessionMemoryEntry {
    if (typeof value !== "string" || Buffer.byteLength(value) > maxEntryBytes) throw new Error("Invalid stored memory.");
    const entry = JSON.parse(value) as SessionMemoryEntry;
    if (!entry || entry.id !== id || entry.slot !== slot || entry.scope !== "session" || entry.scopeId !== sessionId ||
        entry.type !== "episodic" || !Number.isFinite(Date.parse(entry.lastVerifiedAt)) || taskTextError(entry.content, true) ||
        !Array.isArray(entry.tags) || entry.tags.some(tag => taskTextError(tag, true)) ||
        !Array.isArray(entry.sources) || !entry.sources.length ||
        entry.sources.some(source => !source || source.type !== "summary" ||
          !Number.isFinite(Date.parse(source.observedAt)) || taskTextError(source.reference, true))) {
      throw new Error("Invalid stored memory.");
    }
    return Object.freeze({
      ...entry, tags: Object.freeze(entry.tags), sources: Object.freeze(entry.sources.map(Object.freeze)) as MemoryEntry["sources"],
    });
  }

  function entriesAt(db: DatabaseSync, now: number, slot?: SummarySlot) {
    return db.prepare(`SELECT id, slot, entry FROM session_memory
      WHERE namespace = ? AND (expires_at IS NULL OR expires_at > ?) AND (? IS NULL OR slot = ?)
      AND written_at >= ? AND length(CAST(entry AS BLOB)) <= ?
      ORDER BY written_at DESC, rowid DESC LIMIT ?`)
      .all(namespace, now, slot ?? null, slot ?? null, oldestAllowed(now), maxEntryBytes, maxEntries)
      .map(row => decode(row.entry, row.id, row.slot));
  }

  function list(slot?: SummarySlot): readonly SessionMemoryEntry[] {
    if (!allowedTypes.includes("episodic")) return [];
    return withDatabase(false, db => Object.freeze(entriesAt(db, Date.now(), slot)), []);
  }

  function read(id: string): SessionMemoryEntry | undefined {
    if (!allowedTypes.includes("episodic")) return undefined;
    const now = Date.now();
    return withDatabase(false, db => {
      const row = db.prepare(`SELECT id, slot, entry FROM session_memory
        WHERE namespace = ? AND id = ? AND (expires_at IS NULL OR expires_at > ?)
        AND written_at >= ? AND length(CAST(entry AS BLOB)) <= ?`).get(namespace, id, now, oldestAllowed(now), maxEntryBytes);
      return row && decode(row.entry, row.id, row.slot);
    }, undefined);
  }

  function inWriteTransaction(action: (db: DatabaseSync) => void) {
    withDatabase(true, db => {
      db.exec("BEGIN IMMEDIATE;");
      try {
        action(db);
        db.exec("COMMIT;");
      } catch (error) {
        db.exec("ROLLBACK;");
        throw error;
      }
    }, undefined);
  }

  function compatibleKey(first: string, second: string) {
    return JSON.stringify([first, second].sort());
  }

  function readReviews(db: DatabaseSync): ReviewedConflicts {
    const compatible = new Set<string>();
    const superseded = new Set<string>();
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'session_memory_reviews'").get()) {
      const rows = db.prepare("SELECT existing, incoming, resolution FROM session_memory_reviews WHERE namespace = ?").all(namespace);
      for (const { existing, incoming, resolution } of rows) {
        if (typeof existing !== "string" || typeof incoming !== "string") throw new Error("Invalid stored memory review.");
        if (resolution === "replace") superseded.add(existing);
        else compatible.add(compatibleKey(existing, incoming));
      }
    }
    return { compatible, superseded };
  }

  function recordConflict(db: DatabaseSync, reviews: ReviewedConflicts, existing: string, incoming: string, resolution: MemoryConflictResolution) {
    db.prepare(`INSERT INTO session_memory_reviews VALUES (?, ?, ?, ?)
      ON CONFLICT(namespace, existing, incoming) DO UPDATE SET resolution = excluded.resolution`).run(namespace, existing, incoming, resolution);
    if (resolution === "replace") reviews.superseded.add(existing);
    else reviews.compatible.add(compatibleKey(existing, incoming));
  }

  function checkWritePolicy() {
    if (writeMode === "disabled" || !allowedTypes.includes("episodic")) {
      throw new Error("Session memory writes are disabled by the harness.");
    }
  }

  function checkResolution(resolution: MemoryConflictResolution | undefined): asserts resolution is MemoryConflictResolution {
    if (resolution !== "keep-both" && resolution !== "replace") throw new Error("Session memory conflict requires review.");
  }

  function resolveConflict(existingId: string, incomingId: string, resolution: MemoryConflictResolution, approve?: MemoryWriteReview["approve"]) {
    checkWritePolicy();
    checkResolution(resolution);
    if (onConflict === "reject" && resolution === "keep-both") throw new Error("The harness rejects conflicting session memory.");
    inWriteTransaction(db => {
      const entries = entriesAt(db, Date.now());
      const existing = entries.find(entry => entry.id === existingId);
      const incoming = entries.find(entry => entry.id === incomingId);
      const reviews = readReviews(db);
      if (!existing || !incoming || existing.slot !== incoming.slot || !resumeSlots.has(incoming.slot) ||
          existing.content === incoming.content || reviews.superseded.has(existingId) || reviews.superseded.has(incomingId)) {
        throw new Error("Expected two active, differing entries in the same session memory slot.");
      }
      if (writeMode === "require-approval" && approve?.(Object.freeze([existing, incoming])) !== true) {
        throw new Error("Session memory write requires approval.");
      }
      recordConflict(db, reviews, existingId, incomingId, resolution);
    });
  }

  function save(candidates: readonly MemoryCandidate[], review: MemoryWriteReview) {
    checkWritePolicy();
    if (!Array.isArray(candidates)) throw new TypeError("Expected a batch of memory candidates.");
    const selected = [...new Set<MemoryCandidate>(candidates)];
    if (!selected.length) return;
    const now = Date.now();
    const writtenAt = new Date(now).toISOString();
    const expiresAt = maxAgeDays === undefined ? null : now + maxAgeDays * millisecondsPerDay;
    const entries = new Map<string, SessionMemoryEntry>();
    for (const candidate of selected) {
      if (!eligible.has(candidate) || candidate.partial || taskTextError(candidate.content, true) ||
          candidate.sources.some(source => taskTextError(source.reference, true))) {
        throw new Error("Expected a complete, eligible session memory candidate.");
      }
      if (review?.verify?.(candidate) !== true) throw new Error("Session memory candidate was not verified.");
      const { slot, content, tags, sources } = candidate;
      const id = createHash("sha256").update(JSON.stringify([namespace, slot, content, sources.map(source => source.reference)])).digest("hex");
      entries.set(id, Object.freeze({
        id, slot, scope: "session", scopeId: sessionId, type: "episodic", content, tags, sources,
        createdAt: writtenAt, updatedAt: writtenAt, lastVerifiedAt: writtenAt,
        ...(expiresAt === null ? {} : { expiresAt: new Date(expiresAt).toISOString() }),
      }));
    }
    const batch = Object.freeze([...entries.values()]);
    const encoded = batch.map(entry => JSON.stringify(entry));
    if (encoded.some(entry => Buffer.byteLength(entry) > maxEntryBytes)) throw new Error("Session memory entry exceeds its byte limit.");
    if (writeMode === "require-approval" && review.approve?.(batch) !== true) {
      throw new Error("Session memory write requires approval.");
    }
    inWriteTransaction(db => {
      const reviews = readReviews(db);
      const existingById = db.prepare("SELECT id, slot, entry FROM session_memory WHERE namespace = ? AND id = ?");
      const upsert = db.prepare(`INSERT INTO session_memory (namespace, id, slot, written_at, expires_at, entry)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(namespace, id) DO UPDATE SET
        written_at = excluded.written_at, expires_at = excluded.expires_at, entry = excluded.entry`);
      for (const [index, entry] of batch.entries()) {
        if (resumeSlots.has(entry.slot) && !reviews.superseded.has(entry.id)) {
          for (const existing of entriesAt(db, now, entry.slot)) {
            if (existing.content === entry.content || reviews.superseded.has(existing.id) ||
                reviews.compatible.has(compatibleKey(existing.id, entry.id))) continue;
            if (onConflict === "reject") throw new Error("The harness rejects conflicting session memory.");
            const resolution = review.resolveConflict?.(existing, entry);
            checkResolution(resolution);
            recordConflict(db, reviews, existing.id, entry.id, resolution);
          }
        }
        const previous = existingById.get(namespace, entry.id);
        const original = previous && decode(previous.entry, previous.id, previous.slot);
        const payload = original ? JSON.stringify({ ...entry, createdAt: original.createdAt, sources: original.sources }) : encoded[index]!;
        if (Buffer.byteLength(payload) > maxEntryBytes) throw new Error("Session memory entry exceeds its byte limit.");
        upsert.run(namespace, entry.id, entry.slot, now, expiresAt, payload);
      }
      if (pruneExpired) {
        db.prepare("DELETE FROM session_memory WHERE namespace = ? AND (expires_at <= ? OR written_at < ?)")
          .run(namespace, now, oldestAllowed(now));
      }
      db.prepare(`DELETE FROM session_memory WHERE rowid IN (
        SELECT rowid FROM session_memory WHERE namespace = ?
        ORDER BY written_at DESC, rowid DESC LIMIT -1 OFFSET ?
      )`).run(namespace, maxEntries);
      db.prepare(`DELETE FROM session_memory_reviews WHERE namespace = ? AND (
        NOT EXISTS (SELECT 1 FROM session_memory AS m WHERE m.namespace = ? AND m.id = existing)
        OR (resolution = 'keep-both' AND NOT EXISTS (SELECT 1 FROM session_memory AS m WHERE m.namespace = ? AND m.id = incoming))
      )`).run(namespace, namespace, namespace);
    });
  }

  return {
    api: Object.freeze({ sessionId, save, list, read, resolveConflict }) satisfies SessionMemory,
    record(summaries: readonly HistorySummary[]) {
      for (const summary of summaries) for (const candidate of summary.candidates) eligible.add(candidate);
    },
    contextParts(): readonly ContextPart[] {
      if (!retrieval.length || !allowedTypes.includes("episodic")) return [];
      const now = Date.now();
      const { entries, reviews } = withDatabase(false, db => {
        db.exec("BEGIN;");
        const snapshot = { entries: entriesAt(db, now), reviews: readReviews(db) };
        db.exec("COMMIT;");
        return snapshot;
      }, { entries: [], reviews: { compatible: new Set<string>(), superseded: new Set<string>() } });
      const active = entries.filter(entry => resumeSlots.has(entry.slot) && !reviews.superseded.has(entry.id));
      const primary = [...resumeSlots].map(slot => active.find(entry => entry.slot === slot))
        .filter(entry => entry !== undefined);
      const remaining = active.filter(entry => !primary.includes(entry));
      return retrieval.flatMap(rule => {
        const seen = new Set<string>();
        const selected = [...primary, ...remaining].filter(entry => {
          const key = JSON.stringify([entry.slot, entry.content]);
          if (rule.deduplicate && seen.has(key)) return false;
          seen.add(key);
          return true;
        }).slice(0, rule.maxResults);
        return selected.map(entry => {
          const { id, slot, content } = entry;
          const contested = active.some(other => other.slot === slot && other.content !== content &&
            !reviews.compatible.has(compatibleKey(other.id, id)));
          const status = contested ? "needs-review" : undefined;
          const head = { type: "session-memory", id, slot };
          const reference = JSON.stringify({ ...head, disclosure: "reference", status });
          const part = { sourceId: rule.contextSourceId, text: status ? reference : JSON.stringify({ ...head, text: content }) };
          contextReferences.set(part, reference);
          return part;
        });
      });
    },
    referenceFor(part: ContextPart) {
      return contextReferences.get(part);
    },
  };
}
