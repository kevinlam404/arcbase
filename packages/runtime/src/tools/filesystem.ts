import type { BigIntStats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";

import { ToolRequestError, type ToolHandler, type ToolOutput } from "../execution.js";
import type { HarnessSession } from "../session.js";
import { verifyModification } from "../verification.js";
import { worktreeChanges, type TaskWorktree } from "../worktree.js";
import { sameSnapshot, type FileSnapshot } from "./modifications.js";
import { parseChange, prepareChange, type ChangeLimits } from "./changes.js";
import { globName, pathMatcher, validPathPart } from "./paths.js";
import { createSearchTools } from "./search.js";

export async function createFileTools(
  session: HarnessSession,
  workspace: string | TaskWorktree,
) {
  const { controls, resources } = session.harness.guardrails;
  const config = controls?.filesystem;

  if (
    !config ||
    typeof config !== "object" ||
    !("scope" in config) ||
    config.scope !== "workspace" ||
    !("deniedReadPaths" in config) ||
    !Array.isArray(config.deniedReadPaths) ||
    !("maxFileSizeBytes" in config) ||
    typeof config.maxFileSizeBytes !== "number" ||
    !Number.isSafeInteger(config.maxFileSizeBytes) ||
    config.maxFileSizeBytes < 1
  ) {
    throw new Error("Missing or invalid workspace controls.");
  }

  const changes = typeof workspace === "string" || session.readOnly ? undefined : worktreeChanges(workspace, session);
  const root = typeof workspace === "string" ? await realpath(workspace) : workspace.path;
  const workspaceStat = await lstat(root, { bigint: true });

  if (!workspaceStat.isDirectory()) {
    throw new Error("Invalid workspace.");
  }

  const { maxFileSizeBytes } = config;
  const { maxToolOutputBytes } = resources;

  const deniedRead = pathMatcher(config.deniedReadPaths);

  function allowed(parent: string, name: string): boolean {
    return validPathPart(name) && !deniedRead(parent + globName(name));
  }

  function parsePath(input: unknown, allowRoot: boolean): string[] {
    if (!input || typeof input !== "object" ||
        !("path" in input) || typeof input.path !== "string") {
      throw new Error("Expected a relative path.");
    }

    if (allowRoot && input.path === ".") return [];
    const parts = input.path.split("/");
    let parent = "";
    for (const part of parts) {
      if (!allowed(parent, part)) throw new Error("Path denied.");
      parent += globName(part) + "/";
    }
    return parts;
  }

  async function resolvePath(parts: string[], signal: AbortSignal, allowMissing = false) {
    signal.throwIfAborted();
    let path = root;
    let stat = await lstat(root, { bigint: true });
    if (!stat.isDirectory() || stat.dev !== workspaceStat.dev || stat.ino !== workspaceStat.ino) {
      throw new Error("Workspace changed.");
    }

    for (const [index, part] of parts.entries()) {
      signal.throwIfAborted();
      const parent = path;
      path = join(path, part);
      try {
        stat = await lstat(path, { bigint: true });
      } catch (error) {
        if (allowMissing && index === parts.length - 1 && stat.isDirectory() &&
            error instanceof Error && "code" in error && error.code === "ENOENT" &&
            await realpath(parent) === parent) {
          return { path, stat: null };
        }
        throw error;
      }
      if (stat.isSymbolicLink()) throw new Error("Link denied.");
    }

    if (await realpath(path) !== path) throw new Error("Path alias denied.");
    signal.throwIfAborted();
    return { path, stat };
  }

  async function readText(
    path: string,
    stat: BigIntStats,
    signal: AbortSignal,
    purpose: "read" | "change" | "search",
  ) {
    if (!stat.isFile() || stat.nlink !== 1n) throw new Error("Unsupported file.");
    if (stat.size > maxFileSizeBytes) throw new ToolRequestError("INPUT_TOO_LARGE");
    if (purpose === "read" && stat.size > maxToolOutputBytes) throw new ToolRequestError("OUTPUT_TOO_LARGE");

    const file = await open(path, "r");
    try {
      const opened = await file.stat({ bigint: true });
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino ||
          opened.nlink !== 1n || opened.size !== stat.size) {
        throw new Error("File changed.");
      }

      const size = Number(opened.size);
      const buffer = Buffer.alloc(size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        signal.throwIfAborted();
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }

      if (offset !== size) throw new Error("File size changed.");
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: purpose === "change" }).decode(buffer.subarray(0, size));
    } finally {
      await file.close();
    }
  }

  const read: ToolHandler = input => {
    const parts = parsePath(input, false);
    return {
      actions: [],
      summary: "Read " + parts.join("/"),
      async run(signal) {
        const { path, stat } = await resolvePath(parts, signal);
        if (!stat) throw new Error("Missing file.");
        return readText(path, stat, signal, "read");
      },
    };
  };

  const list: ToolHandler = input => {
    const parts = parsePath(input, true);
    const parent = parts.length ? parts.map(globName).join("/") + "/" : "";
    return {
      actions: [],
      summary: "List " + (parts.join("/") || "."),
      async run(signal) {
        const { path, stat } = await resolvePath(parts, signal);
        if (!stat?.isDirectory()) throw new Error("Expected a directory.");

        const names: string[] = [];
        let bytes = 2;
        if (bytes > maxToolOutputBytes) throw new ToolRequestError("OUTPUT_TOO_LARGE");
        for await (const entry of await opendir(path)) {
          signal.throwIfAborted();
          if (!entry.isFile() && !entry.isDirectory()) continue;
          if (!allowed(parent, entry.name)) continue;

          bytes += Buffer.byteLength(JSON.stringify(entry.name)) + (names.length ? 1 : 0);
          if (bytes > maxToolOutputBytes) throw new ToolRequestError("OUTPUT_TOO_LARGE");
          names.push(entry.name);
        }
        return names.sort();
      },
    };
  };

  const handlers = new Map<string, ToolHandler>();
  function register(toolId: string, handler: ToolHandler) {
    const binding = Object.freeze({ session, toolId });
    handlers.set(toolId, Object.freeze(Object.assign(handler, { binding })));
  }

  register("read", read);
  register("list", list);
  if (session.readOnly && controls?.search === undefined) return handlers;
  if (!("deniedWritePaths" in config) || !Array.isArray(config.deniedWritePaths) ||
      !("protectedWritePaths" in config) || !Array.isArray(config.protectedWritePaths)) {
    throw new Error("Missing workspace exclusions.");
  }

  if (controls?.search !== undefined) {
    const excluded = new Set(["**/.git/**", "**/.arcbase/**", ...config.deniedReadPaths,
      ...config.deniedWritePaths, ...config.protectedWritePaths]);
    const search = createSearchTools(session, controls.search, {
      resolvePath, readText, maxFileSizeBytes, excluded: pathMatcher([...excluded]),
    });
    register("glob", search.glob);
    register("grep", search.grep);
  }
  if (session.readOnly) return handlers;

  if (!("maxChangedLinesPerEdit" in config) || typeof config.maxChangedLinesPerEdit !== "number" ||
      !("maxDeletedLinesPerEdit" in config) || typeof config.maxDeletedLinesPerEdit !== "number" ||
      !("maxChangedFilesPerTask" in config) || typeof config.maxChangedFilesPerTask !== "number") {
    throw new Error("Missing workspace change controls.");
  }

  const deniedWrite = pathMatcher(["**/.git/**", ...config.deniedWritePaths]);
  const protectedWrite = pathMatcher(config.protectedWritePaths);
  const limits: ChangeLimits = {
    maxFileSizeBytes,
    maxChangedLinesPerEdit: config.maxChangedLinesPerEdit,
    maxDeletedLinesPerEdit: config.maxDeletedLinesPerEdit,
    maxChangedFilesPerTask: config.maxChangedFilesPerTask,
  };
  if (Object.values(limits).some(limit => !Number.isSafeInteger(limit) || limit < 1)) {
    throw new Error("Invalid workspace change limits.");
  }

  function changeHandler(tool: "write" | "edit"): ToolHandler {
    return input => {
      const parts = parsePath(input, false);
      const relativePath = parts.join("/");
      let candidate = "";
      let protectedPath = false;
      for (const part of parts) {
        candidate += (candidate ? "/" : "") + globName(part);
        if (deniedWrite(candidate)) throw new ToolRequestError("POLICY_DENIED");
        if (protectedWrite(candidate)) protectedPath = true;
      }

      const revision = changes?.revision;
      const change = parseChange(tool, input, maxFileSizeBytes);
      const summary = changes
        ? `${tool} ${relativePath} in task worktree`
        : `Preview ${tool} for ${relativePath} (no disk changes)`;
      const files = session.usage.preparedFiles;
      const path = join(root, relativePath);
      const key = process.platform === "win32" ? path.toLowerCase() : path;

      function checkFileLimit(changed: boolean) {
        if (changed && !files.has(key) && files.size >= limits.maxChangedFilesPerTask) {
          throw new ToolRequestError("FILE_LIMIT");
        }
      }

      async function loadOriginal(signal: AbortSignal): Promise<FileSnapshot> {
        const { path, stat } = await resolvePath(parts, signal, true);
        const parent = await lstat(dirname(path), { bigint: true });
        const content = stat ? await readText(path, stat, signal, "change") : null;
        signal.throwIfAborted();
        return { content, stat, parent };
      }

      let reviewed: FileSnapshot | undefined;
      let appliedRevision: number | undefined;
      let committedOutput: ToolOutput | undefined;

      return {
        get committedOutput() { return committedOutput; },
        actions: protectedPath ? ["filesystem.protected-write"] : [],
        summary,
        async prepareApproval(signal) {
          reviewed = await loadOriginal(signal);
          const result = prepareChange(change, reviewed.content, limits);
          checkFileLimit(result.changed);
          return `${summary}: +${result.added} -${result.deleted} lines, ${result.bytes} bytes`;
        },
        async run(signal) {
          const original = await loadOriginal(signal);
          if (revision !== changes?.revision) throw new ToolRequestError("FILE_CHANGED");
          if (reviewed && !sameSnapshot(reviewed, original)) throw new ToolRequestError("FILE_CHANGED");

          const { content, changed, bytes, added, deleted } = prepareChange(change, original.content, limits);
          checkFileLimit(changed);
          const stopped = session.task.stopReason();
          if (stopped) throw stopped;
          if (changed) {
            changes?.apply(path, original, content, protectedPath);
            appliedRevision = changes?.commandRevision;
            files.add(key);
          }
          if (changes) {
            const output = { applied: changed, path: relativePath, created: original.content === null, bytes, added, deleted };
            if (changed) committedOutput = output;
            return output;
          }
          return {
            applied: false, path: relativePath, wouldCreate: original.content === null,
            wouldChange: changed, bytes, added, deleted,
          };
        },
        async afterSuccess(output, handlers, requestApproval) {
          if (appliedRevision === undefined || typeof workspace === "string" ||
              !output || typeof output !== "object" || !("applied" in output) || !output.applied) return output;
          try {
            const verification = await verifyModification(session, workspace, appliedRevision, handlers, requestApproval);
            if (!verification.length) return output;
            const report = { ...output, verification };
            if (Buffer.byteLength(JSON.stringify(report)) <= resources.maxToolOutputBytes) return report;
            return { applied: true, verificationError: "OUTPUT_TOO_LARGE" };
          } catch (error) {
            const verificationError = error instanceof ToolRequestError ? error.code : "EXECUTION_FAILED";
            return { ...output, verificationError };
          }
        },
      };
    };
  }

  register("write", changeHandler("write"));
  register("edit", changeHandler("edit"));
  return handlers;
}
