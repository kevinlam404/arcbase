import { createRequire } from "node:module";
import type { HarnessTool, LoadedHarness, Result, VerificationCheck } from "@arcbase/core";
import semver from "semver";
import { createTask } from "./task.js";

const { version }: { version: string } = createRequire(import.meta.url)("../package.json");

export interface RuntimeSupport {
  readonly capabilities: ReadonlySet<string>;
  readonly isReadOnlyTool: (tool: HarnessTool) => boolean;
}

export interface SessionError {
  readonly code: "UNKNOWN_MODE" | "INCOMPATIBLE_RUNTIME" | "MISSING_CAPABILITY" | "UNSAFE_TOOL";
  readonly message: string;
}

export interface HarnessSession {
  readonly harness: LoadedHarness;
  readonly mode: string;
  readonly readOnly: boolean;
  readonly tools: readonly HarnessTool[];
  readonly task: ReturnType<typeof createTask>;
  readonly usage: {
    toolCalls: number;
    consecutiveFailures: number;
    readonly preparedFiles: Set<string>;
  };
}

const checksBySession = new WeakMap<HarnessSession, readonly VerificationCheck[]>();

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
  const tools = harness.tools.filter(tool => tool.enabled && allowed.has(tool.id));

  if (selected.readOnly) {
    const unsafe = tools.find(tool => support?.isReadOnlyTool(tool) !== true);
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

  const session: HarnessSession = {
    harness,
    mode,
    readOnly: selected.readOnly,
    tools,
    task: createTask(harness.guardrails.resources.taskTimeoutMs),
    usage: { toolCalls: 0, consecutiveFailures: 0, preparedFiles: new Set() },
  };
  checksBySession.set(session, Object.freeze(harness.verification.checks.map(check => Object.freeze({ ...check }))));
  return { success: true, data: session };
}
