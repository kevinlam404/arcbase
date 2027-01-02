import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";
import { isBuiltinToolId, isReadOnlyTool, type HarnessTool, type LoadedHarness, type Result, type VerificationCheck } from "@arcbase/core";
import semver from "semver";
import { createTask } from "./task.js";
import type { ContextDocument } from "./retrieval.js";
import type { ToolRegistry } from "./tools/registry.js";
import type { ToolOutput } from "./execution.js";
import { createContextBudget, type TokenCounter, type TokenEncoding } from "./context.js";
import { createInstructionAssembler, type SystemInstructionResult } from "./prompt.js";
import { createSessionMemory, validSessionMemoryOptions, type SessionMemory, type SessionMemoryOptions } from "./session-memory.js";

const { version }: { version: string } = createRequire(import.meta.url)("../package.json");

export interface RuntimeSupport {
  readonly readPage?: {
    (path: string, text: string, offset: number): ToolOutput;
    readonly version?: (path: string) => string | undefined;
  };
  readonly toolRegistry?: ToolRegistry;
  readonly contextCatalog?: readonly ContextDocument[];
  readonly sessionMemory?: SessionMemoryOptions;
  readonly countTokens?: TokenCounter;
  readonly tokenEncoding?: TokenEncoding;
  readonly capabilities: ReadonlySet<string>;
  readonly isReadOnlyTool: typeof isReadOnlyTool;
}

export interface SessionError {
  readonly code: "UNKNOWN_MODE" | "INCOMPATIBLE_RUNTIME" | "MISSING_CAPABILITY" | "UNSAFE_TOOL" | "INVALID_TOKENIZER" |
    "INVALID_SESSION_MEMORY";
  readonly message: string;
}

export interface HarnessSession {
  readonly readPage?: NonNullable<RuntimeSupport["readPage"]>;
  readonly harness: LoadedHarness;
  readonly mode: string;
  readonly readOnly: boolean;
  readonly permitsReadOnlyTool: (tool: HarnessTool) => boolean;
  readonly tools: readonly HarnessTool[];
  readonly toolRegistry?: ToolRegistry;
  readonly task: ReturnType<typeof createTask>;
  readonly context: ReturnType<typeof createContextBudget>;
  readonly memory?: SessionMemory;
  readonly assembleSystemInstructions: () => SystemInstructionResult;
  readonly usage: {
    toolCalls: number;
    consecutiveFailures: number;
    readonly preparedFiles: Set<string>;
  };
}

const checksBySession = new WeakMap<HarnessSession, readonly VerificationCheck[]>();
const commandsBySession = new WeakMap<HarnessSession, Map<string, unknown>>();
const capabilitiesBySession = new WeakMap<HarnessSession, ReadonlySet<string>>();

export function matchesSessionCommand(session: HarnessSession, id: string, command: unknown) {
  const commands = commandsBySession.get(session);
  return commands?.has(id) === true && isDeepStrictEqual(commands.get(id), command);
}

export function sessionChecks(session: HarnessSession) {
  const checks = checksBySession.get(session);
  if (!checks) throw new Error("Unknown harness session.");
  return checks;
}

export function createSession(
  harness: LoadedHarness,
  mode = harness.domain.defaultMode,
  support?: RuntimeSupport,
): Result<HarnessSession, { error: SessionError }> {
  return initializeSession(harness, mode, support);
}

export function createReadOnlyChildSession(
  parent: HarnessSession,
  harness: LoadedHarness,
  mode: string,
  isReadOnlyTool: RuntimeSupport["isReadOnlyTool"],
  hasAccess: () => boolean,
): Result<HarnessSession, { error: SessionError }> {
  const capabilities = capabilitiesBySession.get(parent);
  if (!capabilities || (parent.readOnly && !parent.tools.some(tool => tool.id === "delegate")) ||
      harness.domain.modes[mode]?.readOnly !== true) {
    return { success: false, error: { code: "UNSAFE_TOOL", message: "Delegation requires a read-only child mode." } };
  }
  return initializeSession(harness, mode, {
    capabilities,
    countTokens: parent.context.countTokens,
    ...(parent.readPage && { readPage: parent.readPage }),
    isReadOnlyTool: tool => isReadOnlyTool(tool) && (!parent.readOnly || parent.permitsReadOnlyTool(tool)),
  }, { session: parent, hasAccess });
}

function initializeSession(
  harness: LoadedHarness,
  mode: string,
  support?: RuntimeSupport,
  parent?: { readonly session: HarnessSession; readonly hasAccess: () => boolean },
): Result<HarnessSession, { error: SessionError }> {
  const { modes } = harness.domain;
  const selected = Object.hasOwn(modes, mode) ? modes[mode] : undefined;

  if (!selected) {
    return {
      success: false,
      error: {
        code: "UNKNOWN_MODE",
        message: `Unknown mode "${mode}" for ${harness.manifest.id}.`,
      },
    };
  }

  const { requires } = harness.manifest;
  if (!semver.satisfies(version, requires.runtime)) {
    return {
      success: false,
      error: {
        code: "INCOMPATIBLE_RUNTIME",
        message: `Runtime ${version} does not satisfy ${requires.runtime}.`,
      },
    };
  }

  const missing = requires.capabilities.filter(id => !support?.capabilities.has(id));
  if (missing.length) {
    return {
      success: false,
      error: {
        code: "MISSING_CAPABILITY",
        message: `Missing runtime capabilities: ${missing.join(", ")}.`,
      },
    };
  }

  const allowed = new Set(selected.tools);
  const parentTools = parent && new Set(parent.session.tools.filter(tool => tool.enabled && tool.type === "native").map(tool => tool.id));
  const registry = support?.toolRegistry;
  const tools = harness.tools.filter(tool => {
    if (!tool.enabled || !allowed.has(tool.id) || (parentTools && !parentTools.has(tool.id))) return false;
    return tool.type !== "native" || !tool.optional || isBuiltinToolId(tool.id) || !!registry?.get(tool.id);
  });

  function permitsReadOnlyTool(tool: HarnessTool): boolean {
    const approvedReadOnly = tool.id === "delegate"
      ? !parent && support?.capabilities.has("read-only-delegation") === true
      : registry?.get(tool.id)?.readOnly;
    if (!isReadOnlyTool(tool, approvedReadOnly)) return false;
    try {
      return !support || support.isReadOnlyTool(tool, approvedReadOnly) === true;
    } catch {
      return false;
    }
  }

  if (selected.readOnly) {
    const unsafe = tools.find(tool => !permitsReadOnlyTool(tool));
    if (unsafe) {
      return {
        success: false,
        error: {
          code: "UNSAFE_TOOL",
          message: `Tool "${unsafe.id}" is not approved for read-only mode "${mode}".`,
        },
      };
    }
  }

  const { countTokens, tokenEncoding } = support ?? {};
  if ((countTokens !== undefined && typeof countTokens !== "function") ||
      (tokenEncoding !== undefined && (countTokens || !["o200k_base", "cl100k_base"].includes(tokenEncoding)))) {
    return { success: false, error: { code: "INVALID_TOKENIZER", message: "Choose one supported encoding or a custom token counter." } };
  }
  const memoryOptions = support?.sessionMemory;
  if (memoryOptions !== undefined && !validSessionMemoryOptions(memoryOptions)) {
    return { success: false, error: { code: "INVALID_SESSION_MEMORY", message: "Provide an absolute database path and a valid session ID." } };
  }
  const memory = memoryOptions === undefined ? undefined : createSessionMemory(harness, memoryOptions);
  const task = createTask(harness.guardrails.resources.taskTimeoutMs, parent?.session.task);
  const promptCaching = support?.capabilities.has("prompt-caching") &&
    (requires.capabilities.includes("prompt-caching") || requires.optionalCapabilities.includes("prompt-caching"));
  const assemble = createInstructionAssembler(harness, mode);
  const assembleSystemInstructions = (): SystemInstructionResult =>
    parent && !parent.hasAccess() ? { success: false, error: "INVALID_SYSTEM_SOURCE" } : assemble(session);
  const session: HarnessSession = {
    harness,
    mode,
    readOnly: selected.readOnly,
    ...(selected.readOnly && support?.readPage && { readPage: support.readPage }),
    permitsReadOnlyTool,
    tools,
    ...(support?.toolRegistry && { toolRegistry: support.toolRegistry }),
    task,
    context: createContextBudget(
      harness, task, assembleSystemInstructions, countTokens, tokenEncoding, support?.contextCatalog, promptCaching, memory,
    ),
    ...(memory && { memory: memory.api }),
    assembleSystemInstructions,
    usage: parent?.session.usage ?? { toolCalls: 0, consecutiveFailures: 0, preparedFiles: new Set() },
  };
  capabilitiesBySession.set(session, new Set(support?.capabilities));
  const checks = selected.readOnly && harness.verification.scope === "writable" ? [] : harness.verification.checks;
  checksBySession.set(session, Object.freeze(checks.map(check => Object.freeze({ ...check }))));
  const execution = harness.guardrails.controls?.execution;
  if (execution && typeof execution === "object" && "allowedCommands" in execution && Array.isArray(execution.allowedCommands)) {
    const commands = new Map<string, unknown>();
    for (const entry of execution.allowedCommands) {
      if (typeof entry?.id !== "string") continue;
      commands.set(entry.id, commands.has(entry.id) ? null : structuredClone(entry));
    }
    commandsBySession.set(session, commands);
  }
  return { success: true, data: session };
}
