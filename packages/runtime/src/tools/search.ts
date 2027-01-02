import { hash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { opendir } from "node:fs/promises";
import ignore from "ignore";

import { ToolRequestError, type ToolHandler } from "../execution.js";
import type { HarnessSession } from "../session.js";
import type { ObservationValidity } from "../observations.js";
import { defineTool } from "../tool-definitions.js";
import { globName, validPathPart } from "./paths.js";

interface SearchWorkspace {
  maxFileSizeBytes: number;
  excluded: (name: string) => boolean;
  trackPaths: () => {
    resolve: (parts: string[], signal: AbortSignal, allowMissing?: boolean) =>
      Promise<{ path: string; stat: BigIntStats | null }>;
    reuse: ObservationValidity;
  };
  readText: (path: string, stat: BigIntStats, signal: AbortSignal, purpose: "search") => Promise<string>;
}

type Cursor = { file: string; line: number; version?: string };
type Match = string | { path: string; line: number; text: string; clipped: boolean };
type IgnoreLayer = { prefix: string; rules: ignore.Ignore };

const maxDepth = 48;
const maxPatternLength = 512;
const maxScopeLength = 4096;
const maxCursorPathLength = 32768;
const cursorVersion = /^[a-f0-9]{64}$/;
const binaryControls = /[\x00-\x08\x0e-\x1f\x7f]/;

function exceedsCodePointLimit(value: string, limit: number) {
  if (value.length <= limit) return false;
  if (value.length > limit * 2) return true;
  return [...value].length > limit;
}

function parseCursor(value: unknown): Cursor {
  if (value === undefined) return { file: "", line: 1 };
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !["file", "line", "version"].includes(key)) ||
      !("file" in value) || typeof value.file !== "string" || !value.file || exceedsCodePointLimit(value.file, maxCursorPathLength) ||
      !("line" in value) || typeof value.line !== "number" || !Number.isSafeInteger(value.line) || value.line < 1) {
    throw new ToolRequestError("INVALID_INPUT");
  }
  const { file, line } = value;
  if ("version" in value && (typeof value.version !== "string" || !cursorVersion.test(value.version))) {
    throw new ToolRequestError("INVALID_INPUT");
  }
  const parts = file.split("/");
  if (file.endsWith("/")) parts.pop();
  if (!parts.length || parts.length > maxDepth || !parts.every(validPathPart)) throw new ToolRequestError("INVALID_INPUT");
  if (line === 1) return { file, line };
  if (file.endsWith("/") || !("version" in value) || typeof value.version !== "string") {
    throw new ToolRequestError("INVALID_INPUT");
  }
  return { file, line, version: value.version };
}

function matchesSequence(
  values: string[],
  pattern: string[],
  wildcard: string,
  matches: (value: string, part: string) => boolean,
) {
  let value = 0;
  let part = 0;
  let wildcardIndex = -1;
  let consumed = 0;
  while (value < values.length) {
    if (pattern[part] === wildcard) {
      wildcardIndex = part++;
      consumed = value;
    } else if (part < pattern.length && matches(values[value]!, pattern[part]!)) {
      value++;
      part++;
    } else if (wildcardIndex >= 0) {
      part = wildcardIndex + 1;
      value = ++consumed;
    } else {
      return false;
    }
  }
  while (pattern[part] === wildcard) part++;
  return part === pattern.length;
}

function filePattern(pattern: string) {
  const parts = pattern.split("/");
  if (parts.length > maxDepth || parts.filter(part => part === "**").length > 6 ||
      parts.some(part => !part || part === "." || part === ".." || /[\\:<>|"{}[\]()!]/.test(part) ||
        (part !== "**" && part.includes("**")))) {
    throw new ToolRequestError("INVALID_INPUT");
  }
  function matchesName(name: string, part: string) {
    if (!part.includes("*") && !part.includes("?")) return name === part;
    return matchesSequence([...name], [...part], "*", (char, token) => token === "?" || char === token);
  }
  return (name: string) => matchesSequence(name.split("/"), parts, "**", matchesName);
}

function ignored(layers: IgnoreLayer[], name: string) {
  for (const { prefix, rules } of layers) {
    const result = rules.test(name.slice(prefix.length));
    if (result.ignored || result.unignored) return result.ignored;
  }
  return false;
}

export function createSearchTools(session: HarnessSession, config: unknown, workspace: SearchWorkspace) {
  function limit(key: string) {
    const value = config && typeof config === "object" && Object.hasOwn(config, key)
      ? (config as Record<string, unknown>)[key] : undefined;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
      throw new Error("Invalid search limit " + key);
    }
    return value;
  }

  const maxResults = limit("maxResults");
  const defaultLimit = Math.min(25, maxResults);
  const maxEntries = limit("maxEntries");
  const maxFiles = limit("maxFiles");
  const maxScanBytes = limit("maxScanBytes");
  const maxSnippetLength = limit("maxSnippetLength");
  const output = session.harness.context.toolOutput;
  const maxBytes = session.harness.guardrails.resources.maxToolOutputBytes;

  function parseSearch(tool: "grep" | "glob", input: unknown) {
    if (!input || typeof input !== "object" || Object.keys(input).some(key =>
        !["path", "pattern", "limit", "cursor"].includes(key)) || !("pattern" in input) || typeof input.pattern !== "string" ||
        !input.pattern || exceedsCodePointLimit(input.pattern, maxPatternLength) || /[\x00-\x1f]|\p{Surrogate}/u.test(input.pattern)) {
      throw new ToolRequestError("INVALID_INPUT");
    }
    const pattern = input.pattern;
    const matchPath = tool === "glob" ? filePattern(pattern) : undefined;
    const path = "path" in input ? input.path : ".";
    const count = "limit" in input ? input.limit : defaultLimit;
    const cursor = parseCursor("cursor" in input ? input.cursor : undefined);
    if (typeof path !== "string" || exceedsCodePointLimit(path, maxScopeLength) || typeof count !== "number" ||
        !Number.isSafeInteger(count) || count < 1 || count > maxResults ||
        cursor.line > workspace.maxFileSizeBytes + 1 ||
        (cursor.file && path !== "." && cursor.file !== path && !cursor.file.startsWith(path + "/")) ||
        (matchPath && cursor.line !== 1)) throw new ToolRequestError("INVALID_INPUT");

    const scope = path === "." ? [] : path.split("/");
    if (scope.length > maxDepth || !scope.every(validPathPart)) throw new ToolRequestError("INVALID_INPUT");
    let parent = "";
    for (const part of scope) {
      parent += globName(part);
      if (workspace.excluded(parent)) throw new ToolRequestError("POLICY_DENIED");
      parent += "/";
    }

    return { pattern, matchPath, scope, pageSize: count, cursor, path };
  }

  async function search(query: ReturnType<typeof parseSearch>, signal: AbortSignal, resolve: ReturnType<SearchWorkspace["trackPaths"]>["resolve"]) {
    const { pattern, matchPath, scope, pageSize, cursor } = query;
    let entries = 0;
    let scanned = 0;
    let bytes = 0;
    let skipped = 0;
    let reason: "results" | "output" | "scan" | "scope" | null = null;
    let nextCursor: Cursor | null = null;
    const results: Match[] = [];
    const positions: Cursor[] = [];
    const page = () => ({ results, skipped, truncated: reason !== null, reason, nextCursor });

    function exceedsOutputLimit(candidate: ReturnType<typeof page>) {
      checkTask();
      const text = JSON.stringify(candidate);
      if (Buffer.byteLength(text) > maxBytes) return true;
      try {
        return session.context.countTokens(text) > session.context.maxToolOutputTokens;
      } catch {
        throw new ToolRequestError("TOKEN_COUNT_FAILED");
      }
    }

    function checkTask() {
      signal.throwIfAborted();
      const stopped = session.task.stopReason();
      if (stopped) throw stopped;
    }

    function stop(why: "results" | "output" | "scan", position: Cursor) {
      reason = why;
      if (output.pagination) nextCursor = position;
    }

    function add(match: Match, position: Cursor) {
      if (results.length >= pageSize) return stop("results", position);
      results.push(match);
      positions.push(position);
      if (Buffer.byteLength(JSON.stringify(page())) > maxBytes) {
        results.pop();
        positions.pop();
        if (!results.length) throw new ToolRequestError("OUTPUT_TOO_LARGE");
        stop("output", position);
      }
    }

    function reserveRead(file: string, size: number, layers: IgnoreLayer[]) {
      if (scanned >= maxFiles || bytes + size > maxScanBytes) {
        if (scanned === layers.length || file <= cursor.file) reason = "scope";
        else stop("scan", { file, line: 1 });
        return false;
      }
      scanned++;
      bytes += size;
      return true;
    }

    async function searchFile(parts: string[], layers: IgnoreLayer[], ignoreContent?: string) {
      const name = parts.join("/");
      if (name < cursor.file) return;
      const relative = parts.slice(scope.length).join("/") || parts.at(-1)!;
      if (matchPath && !matchPath(relative)) return;
      const lineStart = name === cursor.file ? cursor.line : 1;
      const { path: absolute, stat } = await resolve(parts, signal);
      if (!stat?.isFile() || stat.nlink !== 1n) return;
      if (stat.size > Math.min(workspace.maxFileSizeBytes, maxScanBytes)) {
        skipped++;
        return;
      }
      if (ignoreContent === undefined && !reserveRead(name, Number(stat.size), layers)) return;
      let text;
      try {
        text = ignoreContent ?? await workspace.readText(absolute, stat, signal, "search");
      } catch (error) {
        if (!(error instanceof TypeError && "code" in error && error.code === "ERR_ENCODING_INVALID_ENCODED_DATA")) throw error;
        skipped++;
        return;
      }
      if (binaryControls.test(text)) {
        skipped++;
        return;
      }
      if (matchPath) return add(name, { file: name, line: 1 });
      let version = lineStart > 1 ? hash("sha256", text) : undefined;
      if (version && version !== cursor.version) throw new ToolRequestError("FILE_CHANGED");
      let line = 0;
      for (const [raw] of text.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/g)) {
        if (++line % 256 === 0) checkTask();
        if (line < lineStart) continue;
        const offset = raw.indexOf(pattern);
        if (offset < 0) continue;
        const value = raw.replace(/[\r\n]+$/, "");
        const start = Math.max(0, offset - Math.max(0, Math.floor((maxSnippetLength - pattern.length) / 3)));
        const snippet = value.slice(start, start + maxSnippetLength).replace(/\p{Surrogate}/gu, "�");
        const position: Cursor = { file: name, line };
        if (line > 1) {
          version ??= hash("sha256", text);
          position.version = version;
        }
        add({ path: name, line, text: snippet, clipped: snippet.length < value.length }, position);
        if (reason) return;
      }
    }

    async function walk(parts: string[], layers: IgnoreLayer[]): Promise<void> {
      checkTask();
      const directory = await resolve(parts, signal);
      const name = parts.join("/");
      if (!directory.stat?.isDirectory()) throw new ToolRequestError("FILE_CHANGED");

      const prefix = name ? name + "/" : "";
      const parent = parts.length ? parts.map(globName).join("/") + "/" : "";
      const rules = await resolve([...parts, ".gitignore"], signal, true);
      let ignoreContent: string | undefined;
      if (rules.stat) {
        if (workspace.excluded(parent + globName(".gitignore")) || rules.stat.size > workspace.maxFileSizeBytes ||
            rules.stat.size > maxScanBytes) {
          reason = "scope";
          return;
        }
        if (!reserveRead(prefix, Number(rules.stat.size), layers)) return;
        const content = await workspace.readText(rules.path, rules.stat, signal, "search");
        ignoreContent = content;
        if (binaryControls.test(content)) {
          reason = "scope";
          return;
        }
        layers = [{ prefix, rules: ignore({ ignorecase: process.platform === "win32" }).add(content) }, ...layers];
      }

      const scoped = scope[parts.length];
      if (scoped !== undefined) {
        const child = [...parts, scoped];
        const { stat } = await resolve(child, signal);
        if (ignored(layers, prefix + scoped + (stat?.isDirectory() ? "/" : ""))) return;
        if (stat?.isDirectory()) await walk(child, layers);
        else if (child.length === scope.length) await searchFile(child, layers, scoped === ".gitignore" ? ignoreContent : undefined);
        return;
      }

      const names: string[] = [];
      for await (const entry of await opendir(directory.path)) {
        checkTask();
        if (++entries > maxEntries) {
          reason = "scope";
          return;
        }
        if ((!entry.isFile() && !entry.isDirectory()) || !validPathPart(entry.name) ||
            workspace.excluded(parent + globName(entry.name))) continue;
        const child = entry.name + (entry.isDirectory() ? "/" : "");
        if (!ignored(layers, prefix + child)) names.push(child);
      }
      for (const child of names.sort()) {
        const key = prefix + child;
        if (key < cursor.file && !(child.endsWith("/") && cursor.file.startsWith(key))) continue;
        if (parts.length >= maxDepth) {
          reason = "scope";
          return;
        }
        checkTask();
        if (child.endsWith("/")) await walk([...parts, child.slice(0, -1)], layers);
        else await searchFile([...parts, child], layers, child === ".gitignore" ? ignoreContent : undefined);
        if (reason) return;
      }
    }

    await walk([], []);
    if (!exceedsOutputLimit(page())) return page();
    let fitting = 0;
    let oversized = results.length;
    while (oversized - fitting > 1) {
      const count = Math.floor((fitting + oversized) / 2);
      stop("output", positions[count]!);
      if (exceedsOutputLimit({ ...page(), results: results.slice(0, count) })) oversized = count;
      else fitting = count;
    }
    if (!fitting) throw new ToolRequestError("OUTPUT_TOO_LARGE");
    results.length = fitting;
    stop("output", positions[fitting]!);
    return page();
  }

  function handler(tool: "grep" | "glob"): ToolHandler {
    return input => {
      const query = parseSearch(tool, input);
      const { resolve, reuse } = workspace.trackPaths();
      return {
        actions: [],
        summary: (tool === "glob" ? "Find files in " : "Search text in ") + query.path,
        reuse,
        run: signal => search(query, signal, resolve),
      };
    };
  }

  function definition(tool: "grep" | "glob") {
    const glob = tool === "glob";
    return defineTool(tool, glob
      ? "Find files by relative glob using *, ? and **."
      : "Find case-sensitive literal text in files and return line snippets.", {
      pattern: { type: "string", minLength: 1, maxLength: maxPatternLength },
      path: { type: "string", minLength: 1, maxLength: maxScopeLength, default: "." },
      limit: { type: "integer", minimum: 1, maximum: maxResults, default: defaultLimit },
      cursor: {
        type: "object", description: "Pass the previous nextCursor unchanged.",
        properties: {
          file: { type: "string", minLength: 1, maxLength: maxCursorPathLength },
          line: { type: "integer", minimum: 1, maximum: glob ? 1 : workspace.maxFileSizeBytes + 1 },
          version: { type: "string", pattern: cursorVersion.source },
        },
        required: ["file", "line"], additionalProperties: false,
        ...(!glob && { anyOf: [
          { properties: { line: { const: 1 } } },
          { required: ["version"] },
        ] }),
      },
    }, ["pattern"]);
  }

  return { glob: handler("glob"), grep: handler("grep"), definition };
}
