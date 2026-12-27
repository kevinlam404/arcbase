import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";

import { ToolRequestError, type RequestApproval } from "./execution.js";
import { createWorktreeChanges } from "./tools/modifications.js";
import type { HarnessSession } from "./session.js";
import { globName, pathMatcher, validPathPart } from "./tools/paths.js";
import type { SandboxSnapshot } from "./tools/sandbox.js";

export type TaskWorktree = Awaited<ReturnType<typeof createTaskWorktree>>;

type WorktreeChanges = ReturnType<typeof createWorktreeChanges>;
const changesByWorktree = new WeakMap<object, WorktreeChanges>();
const sessionWorktrees = new WeakMap<HarnessSession, Set<WorktreeChanges>>();
type GitBaseline = Map<string, { head?: string; staged?: string }>;
const gitState = new WeakMap<TaskWorktree, { identity: string; baseline: GitBaseline }>();

function fileIdentity(mode: string, hash: string) {
  return process.platform === "win32" ? hash : mode + " " + hash;
}

function changeCode(before: string | undefined, after: string | undefined) {
  if (before === after) return " ";
  return !before ? "A" : !after ? "D" : "M";
}

export async function inspectWorktree(
  session: HarnessSession,
  worktree: TaskWorktree,
  snapshot: SandboxSnapshot,
  command: "git.status" | "git.diff",
  signal: AbortSignal,
) {
  worktreeChanges(worktree, session);
  const baseline = gitState.get(worktree)?.baseline;
  if (!baseline) throw new ToolRequestError("WORKTREE_CONFLICT");
  const denied = workspaceRestrictions(session);
  const current = new Map<string, string>();
  const algorithm = worktree.commit.length === 64 ? "sha256" : "sha1";
  for (const { path, executable, content } of snapshot.entries) {
    signal.throwIfAborted();
    if (!content) continue;
    const hash = createHash(algorithm).update("blob " + content.size + "\0");
    hash.update(new Uint8Array(await content.arrayBuffer()));
    current.set(path, fileIdentity(executable ? "100755" : "100644", hash.digest("hex")));
  }
  const lines: string[] = [];
  const paths = new Set([...baseline.keys(), ...current.keys()]);
  for (const path of paths) {
    signal.throwIfAborted();
    if (denied(path)) continue;
    const { head, staged } = baseline.get(path) ?? {};
    const file = current.get(path);
    if (command === "git.diff") {
      const code = changeCode(head, file);
      if (code !== " ") lines.push(code + "\t" + path);
    } else {
      const code = changeCode(head, staged) + changeCode(staged, file);
      if (code !== "  ") lines.push((code === " A" ? "??" : code) + " " + path);
    }
  }
  return { exitCode: 0, stdout: lines.join("\n"), stderr: "", truncated: false };
}

export function worktreeChanges(worktree: TaskWorktree, session: HarnessSession) {
  const changes = changesByWorktree.get(worktree);
  if (!changes || changes.session !== session) throw new Error("Expected this session's task worktree.");
  changes.verifyRoot();
  return changes;
}

export function ownsCompletion(session: HarnessSession, worktree: TaskWorktree) {
  const registered = sessionWorktrees.get(session);
  const selected = changesByWorktree.get(worktree);
  if (!registered || !selected || registered.values().next().value !== selected) return false;
  for (const changes of registered) {
    if (changes !== selected && changes.hasPendingChanges) return false;
  }
  return true;
}

async function gitIdentity(path: string, commit: string) {
  const identity = await git(path, "rev-parse", "--show-toplevel", "--absolute-git-dir", "HEAD", "--abbrev-ref", "HEAD");
  const [top, directory, head, branch] = identity.split(/\r?\n/);
  if (!top || !directory || head !== commit || branch !== "HEAD" || await realpath(top) !== path) {
    throw new ToolRequestError("FILE_CHANGED");
  }
  return identity;
}

export async function verifyWorktreeHead(worktree: TaskWorktree) {
  const current = await gitIdentity(worktree.path, worktree.commit).catch(() => null);
  if (current !== gitState.get(worktree)?.identity) throw new ToolRequestError("FILE_CHANGED");
}

const runGit = promisify(execFile);

function gitCommand(root: string, args: string[]) {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" };
  for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) {
    delete env[key];
  }

  return {
    args: ["--no-optional-locks", "-c", "core.hooksPath=/dev/null", "-C", root, ...args],
    options: { env, windowsHide: true, timeout: 60_000 },
  };
}

async function git(root: string, ...args: string[]): Promise<string> {
  const command = gitCommand(root, args);
  const { stdout } = await runGit("git", command.args, command.options);
  return stdout.replace(/\r?\n$/, "");
}

function streamGit(root: string, args: string[], consume: (chunk: Buffer) => void, input?: string): Promise<void> {
  const command = gitCommand(root, args);
  return new Promise((resolve, reject) => {
    const child = spawn("git", command.args, command.options);
    let diagnostic = "";

    child.on("error", reject);
    child.stdin.on("error", reject);
    child.stdin.end(input);
    child.stdout.on("error", reject);
    child.stderr.on("error", reject);
    child.stdout.on("data", (chunk: Buffer) => {
      try {
        consume(chunk);
      } catch (error) {
        child.kill();
        reject(error);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (!diagnostic) diagnostic = chunk.toString("utf8", 0, 4096).trim();
    });
    child.on("close", (code, signal) => {
      if (code !== 0) {
        reject(new Error(`git ${args[0]} failed (${signal ?? code}): ${diagnostic}`));
        return;
      }
      resolve();
    });
  });
}

async function gitRecords(root: string, args: string[], consume: (record: string) => void) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let pending = "";
  await streamGit(root, args, chunk => {
    const records = (pending + decoder.decode(chunk, { stream: true })).split("\0");
    pending = records.pop() ?? "";
    for (const record of records) consume(record);
  });
  if (pending || decoder.decode()) throw new Error("Incomplete Git path record.");
}

async function hasChanges(root: string, includeIgnored: boolean): Promise<boolean> {
  const status = ["status", "--porcelain", "-z", "--untracked-files=normal", "--ignore-submodules=none"];
  if (includeIgnored) status.push("--ignored");
  let changed = false;
  await streamGit(root, status, () => { changed = true; });
  if (changed) return true;

  await gitRecords(root, ["ls-files", "-v", "-z"], record => {
    if (!record.startsWith("H ")) changed = true;
  });
  return changed;
}

export function workspaceRestrictions(session?: HarnessSession) {
  const rules = ["**/.git/**", "**/.arcbase/**", "**/.env", "**/.env.*", "**/*.pem", "**/*.key", "**/.ssh/**"];
  if (session) {
    const controls = session.harness.guardrails.controls?.filesystem;
    if (!controls || typeof controls !== "object" ||
        !("scope" in controls) || controls.scope !== "workspace" ||
        !("deniedReadPaths" in controls) || !Array.isArray(controls.deniedReadPaths) ||
        !("deniedWritePaths" in controls) || !Array.isArray(controls.deniedWritePaths)) {
      throw new Error("Expected workspace filesystem controls.");
    }
    rules.push(...controls.deniedReadPaths, ...controls.deniedWritePaths);
  }
  const denied = pathMatcher(rules);
  return (name: string) => {
    let candidate = "";
    for (const part of name.split("/")) {
      if (!validPathPart(part)) return true;
      candidate += (candidate ? "/" : "") + globName(part);
      if (denied(candidate)) return true;
    }
    return false;
  };
}

async function workspaceFilePath(root: string, source: string) {
  const resolved = await realpath(source);
  if (resolved === source) return resolved;
  if (process.platform !== "win32" || !resolved.startsWith(root + sep) ||
      resolved.toLowerCase() !== source.toLowerCase()) return;

  for (let parent = dirname(source); parent !== root; parent = dirname(parent)) {
    if (!(await lstat(parent)).isDirectory()) return;
  }
  return resolved;
}

async function copyWorkspaceFile(root: string, target: string, name: string, tracked: boolean) {
  const source = join(root, name);
  let stat;
  try {
    stat = await lstat(source, { bigint: true });
  } catch (error) {
    if (tracked && error instanceof Error && "code" in error &&
        (error.code === "ENOENT" || error.code === "ENOTDIR")) return "missing";
    throw error;
  }
  if (stat.isDirectory() && tracked) return "missing";
  if (!stat.isFile() || stat.nlink !== 1n) return "excluded";
  const resolved = await workspaceFilePath(root, source);
  if (!resolved) return "excluded";

  const destination = join(target, relative(root, resolved));
  await mkdir(dirname(destination), { recursive: true });
  await copyFile(source, destination, constants.COPYFILE_EXCL);
  const current = await lstat(source, { bigint: true });
  if (current.dev !== stat.dev || current.ino !== stat.ino || current.ctimeNs !== stat.ctimeNs ||
      current.mtimeNs !== stat.mtimeNs || current.size !== stat.size || await realpath(source) !== resolved) {
    throw new Error("Source changed during worktree creation. Retry the task.");
  }
  return "copied";
}

async function populateWorktree(root: string, target: string, commit: string, session?: HarnessSession) {
  const denied = workspaceRestrictions(session);
  const indexPath = await git(root, "rev-parse", "--path-format=absolute", "--git-path", "index");
  const initial = await lstat(indexPath, { bigint: true });
  const excluded = new Set<string>();
  const files = new Set<string>();
  const skipped = new Set<string>();
  const missing = new Set<string>();
  const index = new Map<string, string>();

  await gitRecords(root, ["ls-files", "--stage", "-v", "-z"], record => {
    const tab = record.indexOf("\t");
    const name = record.slice(tab + 1);
    const [flag, mode, , stage] = record.slice(0, tab).split(" ");
    if (stage !== "0") throw new Error("Resolve Git index conflicts before starting a task.");
    if (denied(name) || mode !== "100644" && mode !== "100755") {
      excluded.add(name);
      return;
    }
    if (flag === "S" || flag === "s") skipped.add(name);
    index.set(name, record.slice(2));
    files.add(name);
  });

  await gitRecords(root, ["ls-files", "--others", "--exclude-standard", "-z"], name => {
    if (denied(name)) excluded.add(name);
    else files.add(name);
  });

  const remaining = files.values();
  async function copyFiles() {
    for (const name of remaining) {
      const stopped = session?.task.stopReason();
      if (stopped) throw new Error(stopped);
      const result = await copyWorkspaceFile(root, target, name, index.has(name));
      if (result === "missing") missing.add(name);
      if (result === "excluded") {
        excluded.add(name);
        index.delete(name);
      }
    }
  }
  const copies = await Promise.allSettled(Array.from({ length: 8 }, copyFiles));
  for (const result of copies) {
    if (result.status === "rejected") throw result.reason;
  }

  const hidden = [...skipped].filter(name => missing.has(name));
  const stagedPaths = new Set<string>();
  const baseline: GitBaseline = new Map();
  await gitRecords(root, ["ls-tree", "-r", "-z", commit], record => {
    const name = record.slice(record.indexOf("\t") + 1);
    stagedPaths.add(name);
    if (excluded.has(name) || denied(name)) {
      index.set(name, record);
      excluded.add(name);
      hidden.push(name);
    } else if (record.startsWith("100644 blob ") || record.startsWith("100755 blob ")) {
      const [mode, , hash] = record.slice(0, record.indexOf("\t")).split(" ");
      if (!mode || !hash) throw new Error("Invalid Git tree entry.");
      baseline.set(name, { head: fileIdentity(mode, hash) });
    }
  });

  const stagedDiff = ["diff", "--cached", "--ita-invisible-in-index", "--no-renames", "--name-only", "-z"];
  await gitRecords(root, [...stagedDiff, "--diff-filter=A", commit], name => stagedPaths.add(name));
  await gitRecords(root, [...stagedDiff, "--diff-filter=D", commit], name => stagedPaths.delete(name));
  const intent = [...index.keys()].filter(name => !excluded.has(name) && !stagedPaths.has(name));
  for (const name of intent) index.delete(name);
  for (const [name, record] of index) {
    if (excluded.has(name)) continue;
    const [mode, hash] = record.split(" ", 2);
    if (!mode || !hash) throw new Error("Invalid Git index entry.");
    baseline.set(name, { ...baseline.get(name), staged: fileIdentity(mode, hash) });
  }
  for (const name of hidden) baseline.delete(name);

  await git(target, "read-tree", "--empty");
  if (index.size) {
    await streamGit(target, ["update-index", "-z", "--index-info"], () => {}, [...index.values()].join("\0") + "\0");
  }
  if (intent.length) {
    const placeholders = intent.filter(name => missing.has(name));
    for (const name of placeholders) {
      const file = join(target, name);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, "", { flag: "wx" });
    }
    await streamGit(target, ["--literal-pathspecs", "add", "-N", "-f", "--pathspec-from-file=-",
      "--pathspec-file-nul"], () => {}, intent.join("\0") + "\0");
    for (const name of placeholders) await unlink(join(target, name));
  }
  if (hidden.length) {
    await streamGit(target, ["update-index", "--skip-worktree", "-z", "--stdin"], () => {}, hidden.join("\0") + "\0");
  }

  const current = await lstat(indexPath, { bigint: true });
  if (current.ino !== initial.ino || current.ctimeNs !== initial.ctimeNs || current.mtimeNs !== initial.mtimeNs ||
      await git(root, "rev-parse", "HEAD") !== commit) {
    throw new Error("Source index or HEAD changed during worktree creation. Retry the task.");
  }
  const stopped = session?.task.stopReason();
  if (stopped) throw new Error(stopped);
  return { excludedPathCount: excluded.size, baseline };
}

export async function recoverTaskWorktree(
  workspace: string, session: HarnessSession, requestApproval: RequestApproval,
) {
  const root = await realpath(workspace);
  if (session.readOnly || !/^arcbase-task-[a-zA-Z0-9]{6}$/.test(root.slice(root.lastIndexOf(sep) + 1)) ||
      await realpath(await git(root, "rev-parse", "--show-toplevel")) !== root ||
      await git(root, "rev-parse", "--abbrev-ref", "HEAD") !== "HEAD") {
    throw new Error("Expected a detached task worktree and writable session.");
  }
  const created = await lstat(root, { bigint: true });
  const commit = await git(root, "rev-parse", "HEAD");
  const changes = createWorktreeChanges(root, created, session, commit, true, workspaceRestrictions(session));
  try {
    return await changes.rollback(requestApproval);
  } finally {
    changes.close();
  }
}

export async function requireGitWorkspaceRoot(workspace: string) {
  const root = await realpath(workspace);
  const top = await realpath(await git(root, "rev-parse", "--show-toplevel"));
  if (root !== top) throw new Error("Expected the repository root.");
  return root;
}

export async function createTaskWorktree(workspace: string, session?: HarnessSession) {
  const root = await requireGitWorkspaceRoot(workspace);
  const temporaryRoot = await realpath(tmpdir());
  const location = relative(root, temporaryRoot);
  if (!isAbsolute(location) && location !== ".." && !location.startsWith(`..${sep}`)) {
    throw new Error("The temporary directory must be outside the source workspace.");
  }

  const commit = await git(root, "rev-parse", "--verify", "HEAD^{commit}");
  const sourceHasChanges = await hasChanges(root, false);
  const path = await mkdtemp(join(temporaryRoot, "arcbase-task-"));

  try {
    await git(root, "worktree", "add", "--detach", "--no-checkout", path, commit);
  } catch (error) {
    try {
      await rmdir(path);
    } catch (cleanupError) {
      if (!(cleanupError instanceof Error && "code" in cleanupError && cleanupError.code === "ENOENT")) {
        throw new AggregateError([error, cleanupError], `Inspect incomplete worktree at ${path}.`);
      }
    }
    throw error;
  }

  const created = await lstat(path, { bigint: true });
  async function verifyDirectory() {
    const current = await lstat(path, { bigint: true });
    if (!current.isDirectory() || current.dev !== created.dev || current.ino !== created.ino) {
      throw new Error("Worktree directory changed. Review before removal.");
    }
  }

  let populated;
  let identity;
  try {
    populated = await populateWorktree(root, path, commit, session);
    identity = await gitIdentity(path, commit);
  } catch (error) {
    try {
      await verifyDirectory();
      await git(root, "worktree", "remove", "--force", path);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], `Inspect incomplete worktree at ${path}.`);
    }
    throw error;
  }

  const changes = session && !session.readOnly ? createWorktreeChanges(path, created, session, commit) : undefined;
  const worktree = Object.freeze({
    path,
    commit,
    sourceHasChanges,
    excludedPathCount: populated.excludedPathCount,

    async rollback(requestApproval: RequestApproval) {
      if (!changes) throw new Error("Rollback requires a writable task session.");
      const restored = await changes.rollback(requestApproval);
      if (restored.length) sessionWorktrees.get(changes.session)?.delete(changes);
      return restored;
    },

    async removeIfClean() {
      await verifyDirectory();
      const head = await git(path, "rev-parse", "HEAD");
      const branch = await git(path, "rev-parse", "--abbrev-ref", "HEAD");
      if (head !== commit || branch !== "HEAD" || await hasChanges(path, true)) {
        throw new Error("Worktree contains changes or index flags that can hide edits. Review before removal.");
      }

      await git(root, "worktree", "remove", path);
      changes?.close(true);
      if (changes) sessionWorktrees.get(changes.session)?.delete(changes);
      gitState.delete(worktree);
      changesByWorktree.delete(worktree);
    },
  });
  if (changes) {
    const registered = sessionWorktrees.get(changes.session) ?? new Set<WorktreeChanges>();
    registered.add(changes);
    sessionWorktrees.set(changes.session, registered);
    changesByWorktree.set(worktree, changes);
    gitState.set(worktree, { identity, baseline: populated.baseline });
  }
  return worktree;
}
