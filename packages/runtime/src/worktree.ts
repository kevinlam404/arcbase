import { execFile, spawn } from "node:child_process";
import { lstat, mkdtemp, realpath, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";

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

function scanGit(root: string, args: string[], matches: (chunk: Buffer) => boolean): Promise<boolean> {
  const command = gitCommand(root, args);
  return new Promise((resolve, reject) => {
    const child = spawn("git", command.args, { ...command.options, stdio: ["ignore", "pipe", "pipe"] });
    let found = false;
    let diagnostic = "";

    child.on("error", reject);
    child.stdout.on("error", reject);
    child.stderr.on("error", reject);
    child.stdout.on("data", (chunk: Buffer) => {
      if (!found) found = matches(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (!diagnostic) diagnostic = chunk.toString("utf8", 0, 4096).trim();
    });
    child.on("close", (code, signal) => {
      if (code !== 0) {
        reject(new Error(`git ${args[0]} failed (${signal ?? code}): ${diagnostic}`));
        return;
      }
      resolve(found);
    });
  });
}

async function hasChanges(root: string, includeIgnored: boolean): Promise<boolean> {
  const status = ["status", "--porcelain", "-z", "--untracked-files=normal", "--ignore-submodules=none"];
  if (includeIgnored) status.push("--ignored");
  if (await scanGit(root, status, chunk => chunk.length > 0)) return true;

  const ordinaryTracked = "H".charCodeAt(0);
  let atRecordStart = true;
  return scanGit(root, ["ls-files", "-v", "-z"], chunk => {
    let offset = 0;
    while (offset < chunk.length) {
      if (atRecordStart && chunk[offset] !== ordinaryTracked) return true;
      const end = chunk.indexOf(0, offset);
      atRecordStart = end !== -1;
      if (!atRecordStart) break;
      offset = end + 1;
    }
    return false;
  });
}

export async function createTaskWorktree(workspace: string) {
  const root = await realpath(workspace);
  const top = await realpath(await git(root, "rev-parse", "--show-toplevel"));
  if (root !== top) throw new Error("Expected the repository root.");

  const temporaryRoot = await realpath(tmpdir());
  const location = relative(root, temporaryRoot);
  if (!isAbsolute(location) && location !== ".." && !location.startsWith(`..${sep}`)) {
    throw new Error("The temporary directory must be outside the source workspace.");
  }

  const commit = await git(root, "rev-parse", "--verify", "HEAD^{commit}");
  const sourceHasChanges = await hasChanges(root, false);
  const path = await mkdtemp(join(temporaryRoot, "arcbase-task-"));

  try {
    await git(root, "worktree", "add", "--detach", path, commit);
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
  return {
    path,
    commit,
    sourceHasChanges,

    async removeIfClean() {
      const current = await lstat(path, { bigint: true });
      if (!current.isDirectory() || current.dev !== created.dev || current.ino !== created.ino) {
        throw new Error("Worktree directory changed. Review before removal.");
      }

      const head = await git(path, "rev-parse", "HEAD");
      const branch = await git(path, "rev-parse", "--abbrev-ref", "HEAD");
      if (head !== commit || branch !== "HEAD" || await hasChanges(path, true)) {
        throw new Error("Worktree contains changes or index flags that can hide edits. Review before removal.");
      }

      await git(root, "worktree", "remove", path);
    },
  };
}
