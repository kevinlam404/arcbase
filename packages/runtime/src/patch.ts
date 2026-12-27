import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { CompletionResult } from "./completion.js";
import { ToolRequestError } from "./execution.js";
import type { HarnessSession } from "./session.js";
import type { Version } from "./tools/journal.js";
import { captureSnapshot } from "./tools/snapshot.js";
import { verifyWorktreeHead, worktreeChanges, type TaskWorktree } from "./worktree.js";

const runGit = promisify(execFile);

export async function createVerifiedPatch(
  session: HarnessSession,
  worktree: TaskWorktree,
  verification: Extract<CompletionResult, { success: true }>,
  signal: AbortSignal = new AbortController().signal,
): Promise<string> {
  signal.throwIfAborted();
  if (session.task.stopReason() !== "TASK_COMPLETED") throw new ToolRequestError("WORKTREE_CONFLICT");
  const changes = worktreeChanges(worktree, session);
  await verifyWorktreeHead(worktree);
  const snapshot = await captureSnapshot(session, worktree, signal, true);
  if (snapshot.digest !== verification.snapshotDigest) throw new ToolRequestError("FILE_CHANGED");

  const entries = changes.patchEntries();
  if (!entries.length) return "";

  const files = new Map(snapshot.entries.map(entry => [entry.path, entry]));
  const root = await mkdtemp(join(tmpdir(), "arcbase-patch-"));
  try {
    await mkdir(join(root, "a"));
    await mkdir(join(root, "b"));
    async function materialize(side: string, name: string, version: Version | null) {
      if (!version) return;
      const path = join(root, side, name);
      await mkdir(dirname(path), { recursive: true });
      const mode = version.mode & 0o111 ? 0o700 : 0o600;
      await writeFile(path, version.content, { flag: "wx", mode, signal });
    }

    for (const { name, original, current } of entries) {
      signal.throwIfAborted();
      const file = files.get(name);
      if (current
        ? !file?.content || !Buffer.from(await file.content.arrayBuffer()).equals(Buffer.from(current.content))
        : file) throw new ToolRequestError("FILE_CHANGED");
      await materialize("a", name, original);
      await materialize("b", name, current);
    }

    try {
      const { stdout } = await runGit("git", [
        "diff", "--no-index", "--no-prefix", "--no-ext-diff", "--no-textconv", "--no-renames",
        "--color=never", "--binary", "--", "a", "b",
      ], {
        cwd: root, signal, windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
        env: {
          PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
          GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
          GIT_CEILING_DIRECTORIES: dirname(root), LC_ALL: "C",
        },
      });
      return stdout;
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === 1 &&
          "stdout" in error && typeof error.stdout === "string" && error.stdout && "stderr" in error && !error.stderr) {
        return error.stdout;
      }
      throw error;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
