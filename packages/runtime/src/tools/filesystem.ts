import { lstat, open, opendir, realpath } from "node:fs/promises";
import { join, posix } from "node:path";

import { ToolSizeLimitError, type ToolHandler } from "../execution.js";
import type { HarnessSession } from "../session.js";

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

  const patterns = config.deniedReadPaths.map((rule: string) =>
    rule.replace(/(?:\/\*\*)+$/, "").split("/")
      .map(part => part === "**" ? part : globName(part))
      .join("/"),
  );

  function allowed(parent: string, name: string): boolean {
    if (!name || /[\\/:*?"<>|\x00-\x1f]|[. ]$/.test(name)) return false;
    if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(name)) return false;
    if (process.platform === "win32" && name.includes("~")) return false;

    const candidate = parent + globName(name);
    return !patterns.some(pattern => posix.matchesGlob(candidate, pattern));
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

  async function resolvePath(parts: string[], signal: AbortSignal) {
    signal.throwIfAborted();
    let path = root;
    let stat = await lstat(root, { bigint: true });
    if (!stat.isDirectory() || stat.dev !== workspaceStat.dev || stat.ino !== workspaceStat.ino) {
      throw new Error("Workspace changed.");
    }

    for (const part of parts) {
      signal.throwIfAborted();
      path = join(path, part);
      stat = await lstat(path, { bigint: true });
      if (stat.isSymbolicLink()) throw new Error("Link denied.");
    }

    if (await realpath(path) !== path) throw new Error("Path alias denied.");
    signal.throwIfAborted();
    return { path, stat };
  }

  const read: ToolHandler = input => {
    const parts = parsePath(input, false);
    return {
      actions: [],
      summary: "Read " + parts.join("/"),
      async run(signal) {
        const { path, stat } = await resolvePath(parts, signal);
        if (!stat.isFile() || stat.nlink !== 1n) throw new Error("Unsupported file.");
        if (stat.size > maxFileSizeBytes) throw new ToolSizeLimitError("INPUT_TOO_LARGE");
        if (stat.size > maxToolOutputBytes) throw new ToolSizeLimitError("OUTPUT_TOO_LARGE");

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
          return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
        } finally {
          await file.close();
        }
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
        if (!stat.isDirectory()) throw new Error("Expected a directory.");

        const names: string[] = [];
        let bytes = 2;
        if (bytes > maxToolOutputBytes) throw new ToolSizeLimitError("OUTPUT_TOO_LARGE");
        for await (const entry of await opendir(path)) {
          signal.throwIfAborted();
          if (!entry.isFile() && !entry.isDirectory()) continue;
          if (!allowed(parent, entry.name)) continue;

          bytes += Buffer.byteLength(JSON.stringify(entry.name)) + (names.length ? 1 : 0);
          if (bytes > maxToolOutputBytes) throw new ToolSizeLimitError("OUTPUT_TOO_LARGE");
          names.push(entry.name);
        }
        return names.sort();
      },
    };
  };

  return new Map<string, ToolHandler>([["read", read], ["list", list]]);
}
