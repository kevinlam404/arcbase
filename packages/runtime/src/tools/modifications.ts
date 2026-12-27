import {
  closeSync, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync,
  realpathSync, renameSync, unlinkSync, writeFileSync, type BigIntStats,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";

import { ToolRequestError, type RequestApproval } from "../execution.js";
import { evaluatePolicy } from "../policy.js";
import type { HarnessSession } from "../session.js";
import { exchangeFiles, replaceTransacted } from "./atomic.js";
import { identity, openJournal, type Checkpoint, type Version } from "./journal.js";
import { validPathPart } from "./paths.js";

export interface FileSnapshot {
  content: string | null;
  stat: BigIntStats | null;
  parent: BigIntStats;
}

export function sameSnapshot(a: FileSnapshot, b: FileSnapshot) {
  if (a.content !== b.content || identity(a.parent) !== identity(b.parent)) return false;
  if (!a.stat || !b.stat) return a.stat === b.stat;
  return identity(a.stat) === identity(b.stat) && a.stat.mode === b.stat.mode &&
    a.stat.mtimeNs === b.stat.mtimeNs && a.stat.ctimeNs === b.stat.ctimeNs;
}

function version(stat: BigIntStats, content: string): Version {
  return { id: identity(stat), modified: String(stat.mtimeNs), mode: Number(stat.mode & 0o777n), content };
}

function inspect(path: string) {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

function matches(path: string, expected: Version | null, links = 1n) {
  const stat = inspect(path);
  if (!expected) return !stat;
  return stat?.isFile() && identity(stat) === expected.id && stat.nlink === links &&
    String(stat.mtimeNs) === expected.modified && Number(stat.mode & 0o777n) === expected.mode &&
    stat.size === BigInt(Buffer.byteLength(expected.content)) && realpathSync.native(path) === path &&
    readFileSync(path).equals(Buffer.from(expected.content));
}

function stage(path: string, content: string, mode: number) {
  const fd = openSync(path, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, content);
      fchmodSync(fd, mode);
      fsyncSync(fd);
      return version(fstatSync(fd, { bigint: true }), content);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    unlinkSync(path);
    throw error;
  }
}

function replaceExisting(
  path: string, staged: string, saved: string, previous: Version, next: Version, session?: HarnessSession,
) {
  function validate() {
    if (!matches(path, previous) || !matches(staged, next)) throw new ToolRequestError("FILE_CHANGED");
    const stopped = session?.task.stopReason();
    if (stopped) throw stopped;
  }

  if (process.platform === "win32") {
    replaceTransacted(path, staged, saved, validate);
    return;
  }

  validate();
  exchangeFiles(path, staged);
  if (!matches(staged, previous)) {
    if (!matches(path, next)) throw new ToolRequestError("RECOVERY_REQUIRED");
    exchangeFiles(path, staged);
    throw new ToolRequestError("FILE_CHANGED");
  }
}

export function createWorktreeChanges(
  root: string, created: BigIntStats, session: HarnessSession, commit = "", recover = false,
  denied?: (name: string) => boolean,
) {
  let journal = recover ? openJournal(root, created, commit, true) : undefined;
  let revision = 0;
  let appliedChanges = 0;
  let restoring = false;
  let closed = recover;

  function verifyRoot() {
    const current = lstatSync(root, { bigint: true });
    if (!current.isDirectory() || identity(current) !== identity(created) || realpathSync.native(root) !== root) {
      throw new ToolRequestError("FILE_CHANGED");
    }
    journal?.verify();
  }

  function target(entry: Checkpoint) {
    if (entry.name.split("/").some(part => !validPathPart(part) || part.toLowerCase() === ".git") ||
        denied?.(entry.name)) throw new ToolRequestError("POLICY_DENIED");
    const path = join(root, entry.name);
    const parent = dirname(path);
    const stat = inspect(parent);
    if (!stat?.isDirectory() || identity(stat) !== entry.parent || realpathSync.native(parent) !== parent) {
      throw new ToolRequestError("FILE_CHANGED");
    }
    return path;
  }

  function settle(entry: Checkpoint) {
    const pending = entry.pending;
    if (!journal || !pending) return;
    const path = target(entry);
    const { staged, saved } = journal;
    const current = inspect(path);
    const linked = (file: string) => current && inspect(file)?.ino === current.ino;
    const links = linked(saved) || linked(staged) ? 2n : 1n;
    const applied = matches(path, pending.next, links);
    if (!applied && !matches(path, entry.current, links)) throw new ToolRequestError("FILE_CHANGED");
    if (inspect(saved)) {
      if (!matches(saved, entry.current, linked(saved) ? 2n : 1n)) throw new ToolRequestError("RECOVERY_REQUIRED");
      unlinkSync(saved);
    }
    if (inspect(staged)) {
      const exchanged = applied && entry.current && pending.next && process.platform !== "win32";
      const expected = exchanged ? entry.current : pending.next;
      if (!matches(staged, expected, linked(staged) ? 2n : 1n)) throw new ToolRequestError("RECOVERY_REQUIRED");
      unlinkSync(staged);
    }
    if (applied) entry.current = pending.next;
    delete entry.pending;
    if (applied ? pending.rollback : pending.first) {
      journal.remove(entry.name);
    } else {
      journal.save(entry);
    }
  }

  function publish(entry: Checkpoint, content: string | null, rollback: boolean, first = false) {
    if (!journal) throw new ToolRequestError("RECOVERY_REQUIRED");
    const path = target(entry);
    const { staged, saved } = journal;
    if (!matches(path, entry.current)) throw new ToolRequestError("FILE_CHANGED");
    const next = content === null ? null : stage(staged, content, entry.original?.mode ?? 0o600);
    try {
      if (!matches(staged, next)) throw new ToolRequestError("FILE_CHANGED");
      entry.pending = { next, rollback, first };
      journal.save(entry);
    } catch (error) {
      const remaining = inspect(staged);
      if (remaining && identity(remaining) === next?.id) unlinkSync(staged);
      throw error;
    }
    try {
      const stopped = !rollback && session.task.stopReason();
      if (stopped) throw stopped;
      if (!matches(target(entry), entry.current)) throw new ToolRequestError("FILE_CHANGED");
      if (!next) {
        renameSync(path, saved);
        if (!matches(saved, entry.current)) {
          linkSync(saved, path);
          unlinkSync(saved);
          throw new ToolRequestError("FILE_CHANGED");
        }
      } else if (entry.current) {
        replaceExisting(path, staged, saved, entry.current, next, rollback ? undefined : session);
      } else {
        if (!matches(staged, next)) throw new ToolRequestError("FILE_CHANGED");
        linkSync(staged, path);
      }
    } catch (error) {
      try {
        const savedFile = inspect(saved);
        if (savedFile && inspect(path)?.ino === savedFile.ino) unlinkSync(saved);
        if (inspect(saved)) throw new ToolRequestError("RECOVERY_REQUIRED");
        if (next && matches(staged, next)) unlinkSync(staged);
        if (inspect(staged)) throw new ToolRequestError("RECOVERY_REQUIRED");
        delete entry.pending;
        if (first) journal.remove(entry.name);
        else journal.save(entry);
      } catch {
        closed = true;
        throw new ToolRequestError("RECOVERY_REQUIRED");
      }
      if (error instanceof Error && "code" in error && error.code === "EEXIST") {
        throw new ToolRequestError("FILE_CHANGED");
      }
      throw error;
    }
    try {
      settle(entry);
    } catch {
      closed = true;
      throw new ToolRequestError("RECOVERY_REQUIRED");
    }
  }

  function apply(path: string, before: FileSnapshot, content: string, protectedPath: boolean) {
    if (closed || restoring) throw new ToolRequestError("FILE_CHANGED");
    verifyRoot();
    const name = relative(root, path).split(sep).join("/");
    journal ??= openJournal(root, created, commit, false);
    const prior = journal.get(name);
    const current = before.stat && before.content !== null ? version(before.stat, before.content) : null;
    const entry = prior ?? { name, parent: identity(before.parent), original: current, current, protectedPath };
    if (entry.name !== name || entry.current?.id !== current?.id || (before.stat && inspect(path)?.ctimeNs !== before.stat.ctimeNs)) {
      throw new ToolRequestError("FILE_CHANGED");
    }
    publish(entry, content, false, !prior);
    appliedChanges++;
  }

  function close(discard = false) {
    closed = true;
    const active = journal;
    journal = undefined;
    active?.close(discard);
  }

  async function rollback(requestApproval: RequestApproval) {
    if (restoring) throw new Error("Rollback already in progress.");
    revision++;
    if (!journal) return [];
    verifyRoot();
    const entries = journal.entries();
    if (recover && !entries.some(entry => entry.pending)) {
      const orphan = inspect(journal.staged);
      if (orphan?.isFile() && orphan.nlink === 1n) unlinkSync(journal.staged);
    }
    if (!entries.length) {
      if (recover) close(true);
      return [];
    }
    const paths = entries.map(entry => relative(root, target(entry)));
    const summary = entries.map(entry =>
      (entry.original ? "Restore " : "Remove ") + JSON.stringify(entry.name),
    ).join("\n");
    const actions = ["checkpoint.restore"];
    if (entries.some(entry => !entry.original)) actions.push("filesystem.delete");
    if (entries.some(entry => entry.protectedPath)) actions.push("filesystem.protected-write");
    function authorize() {
      if (evaluatePolicy(session, "write", actions) === "deny") throw new ToolRequestError("POLICY_DENIED");
    }
    restoring = true;
    try {
      authorize();
      const approved = await requestApproval({
        signal: new AbortController().signal, toolId: "rollback", actions: Object.freeze(actions), summary,
      });
      if (approved !== true) throw new Error("Rollback approval rejected.");
      authorize();
      verifyRoot();
      for (const entry of entries) settle(entry);
      const remaining = journal.entries();
      for (const entry of remaining) {
        if (!matches(target(entry), entry.current)) throw new ToolRequestError("FILE_CHANGED");
      }
      closed = true;
      for (const entry of remaining) publish(entry, entry.original?.content ?? null, true);
      close(true);
      return paths;
    } finally {
      restoring = false;
    }
  }

  return {
    session, apply, rollback, verifyRoot, close,
    patchEntries() {
      verifyRoot();
      const entries = journal?.entries() ?? [];
      for (const entry of entries) {
        target(entry);
        if (entry.pending) throw new ToolRequestError("RECOVERY_REQUIRED");
      }
      return entries;
    },
    get revision() { return revision; },
    get writable() { return !closed && !restoring; },
    get hasPendingChanges() { return appliedChanges > 0 || restoring || closed; },
    get commandRevision() {
      if (closed || restoring) throw new ToolRequestError("FILE_CHANGED");
      return revision + appliedChanges;
    },
  };
}
