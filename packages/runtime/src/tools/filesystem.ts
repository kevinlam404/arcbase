import type { BigIntStats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { join, posix } from "node:path";

import { ToolRequestError, type ToolHandler } from "../execution.js";
import type { HarnessSession } from "../session.js";
import { parseChange, prepareChange, type ChangeLimits } from "./changes.js";

export async function createFileTools(
  session: HarnessSession,
  workspace: string,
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

  const root = await realpath(workspace);
  const workspaceStat = await lstat(root, { bigint: true });

  if (!workspaceStat.isDirectory()) {
    throw new Error("Invalid workspace.");
  }

  const { maxFileSizeBytes } = config;
  const { maxToolOutputBytes } = resources;

  function globName(name: string): string {
    return "name:" + name.toLowerCase();
  }

  function pathMatcher(rules: readonly string[]) {
    const patterns = rules.map(rule =>
      rule.replace(/(?:\/\*\*)+$/, "").split("/")
        .map(part => part === "**" ? part : globName(part))
        .join("/"),
    );
    return (path: string) => patterns.some(pattern => posix.matchesGlob(path, pattern));
  }

  const deniedRead = pathMatcher(config.deniedReadPaths);

  function allowed(parent: string, name: string): boolean {
    if (!name || /[\\/:*?"<>|\x00-\x1f]|[. ]$/.test(name)) return false;
    if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(name)) return false;
    if (process.platform === "win32" && name.includes("~")) return false;

    return !deniedRead(parent + globName(name));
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
    forChange: boolean,
  ) {
    if (!stat.isFile() || stat.nlink !== 1n) throw new Error("Unsupported file.");
    if (stat.size > maxFileSizeBytes) throw new ToolRequestError("INPUT_TOO_LARGE");
    if (!forChange && stat.size > maxToolOutputBytes) throw new ToolRequestError("OUTPUT_TOO_LARGE");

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
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: forChange }).decode(buffer.subarray(0, size));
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
        return readText(path, stat, signal, false);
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
  if (session.readOnly) return handlers;

  if (!("deniedWritePaths" in config) || !Array.isArray(config.deniedWritePaths) ||
      !("protectedWritePaths" in config) || !Array.isArray(config.protectedWritePaths) ||
      !("maxChangedLinesPerEdit" in config) || typeof config.maxChangedLinesPerEdit !== "number" ||
      !("maxDeletedLinesPerEdit" in config) || typeof config.maxDeletedLinesPerEdit !== "number" ||
      !("maxChangedFilesPerTask" in config) || typeof config.maxChangedFilesPerTask !== "number") {
    throw new Error("Missing workspace change controls.");
  }

  const deniedWrite = pathMatcher(config.deniedWritePaths);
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

      const change = parseChange(tool, input, maxFileSizeBytes);
      const summary = `Preview ${tool} for ${relativePath} (no disk changes)`;
      const files = session.usage.preparedFiles;
      const path = join(root, relativePath);
      const key = process.platform === "win32" ? path.toLowerCase() : path;

      function checkFileLimit(changed: boolean) {
        if (changed && !files.has(key) && files.size >= limits.maxChangedFilesPerTask) {
          throw new ToolRequestError("FILE_LIMIT");
        }
      }

      async function loadOriginal(signal: AbortSignal) {
        const { path, stat } = await resolvePath(parts, signal, true);
        const original = stat ? await readText(path, stat, signal, true) : null;
        signal.throwIfAborted();
        return original;
      }

      function preview(original: string | null) {
        const { changed, bytes, added, deleted } = prepareChange(change, original, limits);
        return {
          applied: false,
          path: relativePath,
          wouldCreate: original === null,
          wouldChange: changed,
          bytes,
          added,
          deleted,
        };
      }

      let reviewed: { original: string | null; result: ReturnType<typeof preview> } | undefined;

      return {
        actions: protectedPath ? ["filesystem.protected-write"] : [],
        summary,
        async prepareApproval(signal) {
          const original = await loadOriginal(signal);
          const result = preview(original);
          checkFileLimit(result.wouldChange);
          reviewed = { original, result };
          return `${summary}: +${result.added} -${result.deleted} lines, ${result.bytes} bytes`;
        },
        async run(signal) {
          const original = await loadOriginal(signal);
          if (reviewed && reviewed.original !== original) {
            throw new ToolRequestError("FILE_CHANGED");
          }

          const result = reviewed?.result ?? preview(original);
          checkFileLimit(result.wouldChange);
          const stopped = session.task.stopReason();
          if (stopped) throw stopped;
          if (result.wouldChange) files.add(key);
          return result;
        },
      };
    };
  }

  register("write", changeHandler("write"));
  register("edit", changeHandler("edit"));
  return handlers;
}
