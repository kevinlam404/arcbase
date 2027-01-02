import { lstatSync, type BigIntStats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";

import { ToolRequestError, type ToolHandler, type ToolOutput } from "../execution.js";
import type { HarnessSession } from "../session.js";
import { bindTool, defineTool, type ToolDefinition } from "../tool-definitions.js";
import { verifyModification } from "../verification.js";
import { worktreeChanges, type TaskWorktree } from "../worktree.js";
import { sameSnapshot, type FileSnapshot } from "./modifications.js";
import { parseChange, prepareChange, type ChangeLimits } from "./changes.js";
import { globName, pathMatcher, validPathPart } from "./paths.js";
import { createSearchTools } from "./search.js";

function sameVersion(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.nlink === b.nlink && a.mode === b.mode &&
    a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.birthtimeNs === b.birthtimeNs;
}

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

  function sameWorkspace(stat: BigIntStats) {
    return stat.isDirectory() && stat.dev === workspaceStat.dev && stat.ino === workspaceStat.ino;
  }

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
    if (!sameWorkspace(stat)) {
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

  function trackPaths() {
    const dependencies = new Map<string, BigIntStats | null>();
    const maxDependencies = 64;
    const maxPathLength = 16384;
    let pathLength = 0;
    let overflow = false;

    async function resolve(parts: string[], signal: AbortSignal, allowMissing = false) {
      const result = await resolvePath(parts, signal, allowMissing);
      const key = parts.join("/");
      if (!overflow && !dependencies.has(key)) {
        pathLength += key.length;
        overflow = dependencies.size >= maxDependencies || pathLength > maxPathLength;
        if (!overflow) dependencies.set(key, result.stat);
      }
      return result;
    }

    async function current(signal: AbortSignal) {
      for (const [key, before] of dependencies) {
        const { path, stat } = await resolvePath(key ? key.split("/") : [], signal, !before);
        if (!stat || !before) {
          if (stat !== before) return false;
          continue;
        }
        if (!sameVersion(before, stat)) return false;
        if (stat.isDirectory()) {
          const directory = await opendir(path);
          await directory.close();
        } else {
          if (!stat.isFile() || stat.nlink !== 1n) return false;
          const file = await open(path, "r");
          try {
            if (!sameVersion(before, await file.stat({ bigint: true }))) return false;
          } finally {
            await file.close();
          }
        }
      }
      return true;
    }
    return { resolve, reuse: { current, accepts: () => !overflow && dependencies.size > 0 } };
  }

  async function readText(
    path: string,
    stat: BigIntStats,
    signal: AbortSignal,
    purpose: "read" | "change" | "search",
  ) {
    if (!stat.isFile() || stat.nlink !== 1n) throw new Error("Unsupported file.");
    if (stat.size > maxFileSizeBytes) throw new ToolRequestError("INPUT_TOO_LARGE");
    if (purpose === "read" && !session.readPage && stat.size > maxToolOutputBytes) throw new ToolRequestError("OUTPUT_TOO_LARGE");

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
    const relative = parts.join("/");
    const tracked = trackPaths();
    const reader = session.readPage;
    let revision: string | undefined;
    const offset = input && typeof input === "object" && "offset" in input ? input.offset : 0;
    if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) throw new ToolRequestError("INVALID_INPUT");
    return {
      actions: [],
      summary: "Read " + relative,
      reuse: {
        accepts: () => tracked.reuse.accepts() && (!reader || revision !== undefined),
        current: async signal => await tracked.reuse.current(signal) && reader === session.readPage &&
          (!reader || reader.version?.(relative) === revision),
      },
      async run(signal) {
        const { path, stat } = await tracked.resolve(parts, signal);
        if (!stat) throw new Error("Missing file.");
        const text = await readText(path, stat, signal, "read");
        if (!reader) return text;
        const page = reader(relative, text, offset);
        revision = reader.version?.(relative);
        return page;
      },
    };
  };

  const list: ToolHandler = input => {
    const parts = parsePath(input, true);
    const tracked = trackPaths();
    const parent = parts.length ? parts.map(globName).join("/") + "/" : "";
    return {
      actions: [],
      summary: "List " + (parts.join("/") || "."),
      reuse: tracked.reuse,
      async run(signal) {
        const { path, stat } = await tracked.resolve(parts, signal);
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
  function register(handler: ToolHandler, definition: ToolDefinition) {
    const toolId = definition.name;
    const binding = typeof workspace === "string" ? { session, toolId, workspaceRoot: root } : { session, toolId, worktree: workspace };
    const prepare: ToolHandler = input => {
      if (!input || typeof input !== "object" || Array.isArray(input) ||
          Object.keys(input).some(key => !Object.hasOwn(definition.parameters.properties, key))) {
        throw new ToolRequestError("INVALID_INPUT");
      }
      return handler(input);
    };
    handlers.set(toolId, bindTool(prepare, binding, () => {
      if (!changes?.writable && (toolId === "write" || toolId === "edit")) return undefined;
      try {
        if (!sameWorkspace(lstatSync(root, { bigint: true }))) return undefined;
      } catch {
        return undefined;
      }
      return definition;
    }));
  }

  const path = { type: "string", minLength: 1, description: "Workspace-relative path using /." };
  register(read, session.readPage ? defineTool("read", "Read a text page. Continue with nextOffset.", {
    path, offset: { type: "integer", minimum: 0 },
  }, ["path"]) : defineTool("read", "Read a UTF-8 text file.", { path }));
  register(list, defineTool("list", "List immediate directory entries. Use . for the workspace root.", { path }));
  if (session.readOnly && controls?.search === undefined) return handlers;
  const deniedWritePaths = "deniedWritePaths" in config ? config.deniedWritePaths : session.readOnly ? [] : undefined;
  const protectedWritePaths = "protectedWritePaths" in config ? config.protectedWritePaths : session.readOnly ? [] : undefined;
  if (!Array.isArray(deniedWritePaths) || !Array.isArray(protectedWritePaths)) {
    throw new Error("Missing workspace exclusions.");
  }

  if (controls?.search !== undefined) {
    const excluded = new Set([...config.deniedReadPaths, ...deniedWritePaths, ...protectedWritePaths]);
    const search = createSearchTools(session, controls.search, {
      trackPaths, readText, maxFileSizeBytes, excluded: pathMatcher([...excluded]),
    });
    register(search.glob, search.definition("glob"));
    register(search.grep, search.definition("grep"));
  }
  if (session.readOnly) return handlers;

  if (!("maxChangedLinesPerEdit" in config) || typeof config.maxChangedLinesPerEdit !== "number" ||
      !("maxDeletedLinesPerEdit" in config) || typeof config.maxDeletedLinesPerEdit !== "number" ||
      !("maxChangedFilesPerTask" in config) || typeof config.maxChangedFilesPerTask !== "number") {
    throw new Error("Missing workspace change controls.");
  }

  const deniedWrite = pathMatcher(deniedWritePaths);
  const verificationPaths = "verificationPaths" in config ? config.verificationPaths : [];
  if (!Array.isArray(verificationPaths) || !verificationPaths.every(path => typeof path === "string" && path.length)) {
    throw new Error("Invalid verification paths.");
  }
  const protectedWrite = pathMatcher([...protectedWritePaths, ...verificationPaths]);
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
        async run(signal, recheckAccess) {
          const original = await loadOriginal(signal);
          recheckAccess?.();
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

  register(changeHandler("write"), defineTool("write", "Create or replace a text file in the task worktree.", {
    path, content: { type: "string" },
  }));
  register(changeHandler("edit"), defineTool("edit", "Replace one unique exact match in a task worktree file.", {
    path, oldText: { type: "string", minLength: 1 }, newText: { type: "string" },
  }));
  return handlers;
}
