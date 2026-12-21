import { createHash } from "node:crypto";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { ToolRequestError } from "../execution.js";
import type { HarnessSession } from "../session.js";
import { workspaceRestrictions, type TaskWorktree } from "../worktree.js";
import type { SandboxEntry, SandboxSnapshot } from "./sandbox.js";

const maxSnapshotBytes = 64 * 1024 * 1024;
const maxSnapshotEntries = 20_000;
const maxDepth = 48;

export async function captureSnapshot(
  session: HarnessSession,
  worktree: TaskWorktree,
  signal: AbortSignal,
  includeContent: boolean,
): Promise<SandboxSnapshot> {
  const denied = workspaceRestrictions(session);
  const digest = createHash("sha256");
  const entries: SandboxEntry[] = [];
  let remaining = maxSnapshotBytes;
  let visited = 0;

  async function visit(directory: string, prefix: string, depth: number) {
    signal.throwIfAborted();
    if (depth > maxDepth) throw new ToolRequestError("INPUT_TOO_LARGE");
    const before = await lstat(directory, { bigint: true });
    if (!before.isDirectory() || await realpath(directory) !== directory) throw new ToolRequestError("FILE_CHANGED");
    const names: string[] = [];
    for await (const child of await opendir(directory)) {
      signal.throwIfAborted();
      if (++visited > maxSnapshotEntries) throw new ToolRequestError("INPUT_TOO_LARGE");
      if (!denied(prefix + child.name)) names.push(child.name);
    }
    for (const name of names.sort()) {
      signal.throwIfAborted();
      const path = prefix + name;
      const source = join(directory, name);
      const stat = await lstat(source, { bigint: true });
      if (stat.isDirectory()) {
        digest.update(JSON.stringify([path, "directory"]));
        if (includeContent) entries.push(Object.freeze({ path, executable: false, content: null }));
        await visit(source, path + "/", depth + 1);
        continue;
      }
      if (!stat.isFile() || stat.nlink !== 1n || await realpath(source) !== source) {
        throw new ToolRequestError("POLICY_DENIED");
      }
      if (stat.size > remaining) throw new ToolRequestError("INPUT_TOO_LARGE");
      const size = Number(stat.size);
      remaining -= size;
      const file = await open(source, "r");
      try {
        const opened = await file.stat({ bigint: true });
        if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino ||
            opened.ctimeNs !== stat.ctimeNs || opened.nlink !== 1n || await realpath(source) !== source) {
          throw new ToolRequestError("FILE_CHANGED");
        }
        const bytes = Buffer.alloc(size);
        let offset = 0;
        while (offset < size) {
          signal.throwIfAborted();
          const { bytesRead } = await file.read(bytes, offset, Math.min(65536, size - offset), offset);
          if (!bytesRead) throw new ToolRequestError("FILE_CHANGED");
          offset += bytesRead;
        }
        const after = await file.stat({ bigint: true });
        if (after.ctimeNs !== stat.ctimeNs || after.size !== stat.size || after.nlink !== 1n) {
          throw new ToolRequestError("FILE_CHANGED");
        }
        const executable = (stat.mode & 0o111n) !== 0n;
        digest.update(JSON.stringify([path, executable, size])).update(bytes);
        if (includeContent) entries.push(Object.freeze({ path, executable, content: new Blob([bytes]) }));
      } finally {
        await file.close();
      }
    }
    const after = await lstat(directory, { bigint: true });
    if (after.dev !== before.dev || after.ino !== before.ino || after.ctimeNs !== before.ctimeNs) {
      throw new ToolRequestError("FILE_CHANGED");
    }
  }

  try {
    await visit(worktree.path, "", 0);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ToolRequestError) throw error;
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
      throw new ToolRequestError("FILE_CHANGED");
    }
    throw error;
  }
  return Object.freeze({ digest: digest.digest("hex"), entries: Object.freeze(entries) });
}
