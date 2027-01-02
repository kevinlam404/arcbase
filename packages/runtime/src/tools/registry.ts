import { createHmac, randomBytes } from "node:crypto";
import { isBuiltinToolId, isFileReader } from "@arcbase/core";
import { createValidator } from "@arcbase/validator";
import { ToolRequestError, type ToolHandler, type ToolOutput } from "../execution.js";
import { isRecord } from "../model/provider.js";
import { containsCredential } from "../sensitive-data.js";
import type { HarnessSession } from "../session.js";
import { bindTool, defineTool, freezeSchema, type ToolDefinition } from "../tool-definitions.js";
import type { TaskWorktree } from "../worktree.js";
import { createCommandTool } from "./command.js";
import { createContextCompactTool } from "./context-compact.js";
import { createContextSearchTool } from "./context-search.js";
import { createDelegateTool, type RunExplorer } from "./delegate.js";
import { createFileTools } from "./filesystem.js";
import type { CommandSandbox } from "./sandbox.js";

export interface ToolRegistration {
  readonly name: string;
  readonly description: string;
  readonly properties: ToolDefinition["parameters"]["properties"];
  readonly required?: readonly string[];
  readonly readOnly: boolean;
  readonly reuse?: {
    readonly version: (input: Readonly<Record<string, unknown>>, signal: AbortSignal) =>
      string | undefined | Promise<string | undefined>;
    readonly maxAgeMs?: number;
    readonly accepts?: (result: ToolOutput) => boolean;
  };
  readonly actions?: readonly string[];
  readonly awaitCleanup?: boolean;
  readonly permitsInput?: (input: Readonly<Record<string, unknown>>) => boolean;
  readonly execute: (input: Readonly<Record<string, unknown>>, signal: AbortSignal) => Promise<ToolOutput>;
}

interface RegisteredTool {
  readonly readOnly: boolean;
  readonly actions: readonly string[];
  readonly bind: (session: HarnessSession) => ToolHandler;
}

export interface ToolRegistry {
  readonly get: (id: string) => RegisteredTool | undefined;
}

const approvalKey = randomBytes(32);
const sensitiveField = /password|passwd|secret|token|auth$|authorization|authentication|cookie|api[-_ ]?key|private[-_ ]?key|credential/i;

function approvalSummary(name: string, input: Record<string, unknown>): string {
  const reference = createHmac("sha256", approvalKey).update(JSON.stringify(input)).digest("hex").slice(0, 16);
  let sensitiveKey = false;
  const preview = JSON.stringify(input, (key, value: unknown) => {
    if (containsCredential(key)) sensitiveKey = true;
    if (sensitiveField.test(key) || (typeof value === "string" && containsCredential(value))) return "[redacted]";
    return value;
  }).replace(/[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, character =>
    "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"));
  const details = sensitiveKey ? "[redacted]" : preview;
  return `Run ${name} [${reference}] ${details.length > 400 ? details.slice(0, 400) + "…" : details}`;
}

export function createToolRegistry(registrations: readonly ToolRegistration[]): ToolRegistry {
  if (!Array.isArray(registrations)) throw new TypeError("Expected an array of native tools.");
  const validator = createValidator();
  const tools = new Map<string, RegisteredTool>();
  registrations.forEach((registration: ToolRegistration) => {
    const { name, description, readOnly, properties, required, actions = [], execute, awaitCleanup = false } = registration;
    const { permitsInput } = registration;
    const reuse = registration.reuse;
    if (reuse !== undefined && (!readOnly || !reuse || typeof reuse.version !== "function" ||
        (reuse.accepts !== undefined && typeof reuse.accepts !== "function") ||
        (reuse.maxAgeMs !== undefined && (!Number.isSafeInteger(reuse.maxAgeMs) || reuse.maxAgeMs <= 0)))) {
      throw new TypeError("Reuse requires a read-only tool and a valid version policy.");
    }
    const { version, maxAgeMs, accepts } = reuse ?? {};
    if (typeof name !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(name) ||
        isBuiltinToolId(name) || tools.has(name)) throw new TypeError("Invalid, reserved or duplicate tool name.");
    if (typeof description !== "string" || !description.trim() || typeof readOnly !== "boolean" ||
        typeof execute !== "function" || !isRecord(properties) || !Object.values(properties).every(isRecord) ||
        typeof awaitCleanup !== "boolean" || (permitsInput !== undefined && typeof permitsInput !== "function") || !Array.isArray(actions) ||
        actions.some(action => typeof action !== "string" || !action.trim())) {
      throw new TypeError(`Invalid registration for ${name}.`);
    }
    const definition = structuredClone(defineTool(name, description, properties, required));
    const validate = validator.compile(definition.parameters);
    if ("$async" in validate) throw new TypeError("Tool parameters must use synchronous validation.");
    freezeSchema(definition);
    const grants = Object.freeze([...new Set(actions)]);
    tools.set(name, Object.freeze({
      readOnly,
      actions: grants,
      bind(session: HarnessSession) {
        const prepare: ToolHandler = input => {
          if (session.readOnly && !readOnly) throw new ToolRequestError("POLICY_DENIED");
          if (!isRecord(input) || !validate(input)) throw new ToolRequestError("INVALID_INPUT");
          if (permitsInput && permitsInput(input) !== true) throw new ToolRequestError("POLICY_DENIED");
          let generation: string | undefined;
          let expires = Infinity;
          const revision = async (signal: AbortSignal) => {
            try {
              const value = await version?.(structuredClone(input), signal);
              if (typeof value === "string" && value.length > 0 && value.length <= 512) return value;
            } catch {
              signal.throwIfAborted();
            }
            return undefined;
          };
          return {
            ...(version && { reuse: {
              accepts: (output: ToolOutput) => generation !== undefined && (!accepts || accepts(output)),
              current: async (signal: AbortSignal) => generation !== undefined && performance.now() < expires &&
                await revision(signal) === generation && performance.now() < expires,
            } }),
            actions: grants,
            awaitCleanup,
            summary: `Run ${name}`,
            async prepareApproval() {
              return approvalSummary(name, input);
            },
            async run(signal, recheck) {
              signal.throwIfAborted();
              if (version) {
                if (maxAgeMs !== undefined) expires = performance.now() + maxAgeMs;
                generation = await revision(signal);
                signal.throwIfAborted();
              }
              recheck?.();
              const result = await execute(version ? structuredClone(input) : input, signal);
              if (generation !== undefined && await revision(signal) !== generation) generation = undefined;
              return result;
            },
          };
        };
        return bindTool(prepare, { session, toolId: name }, () => definition);
      },
    }));
  });
  return Object.freeze({ get: (id: string) => tools.get(id) });
}

export async function createSessionTools(
  session: HarnessSession,
  workspace: string | TaskWorktree,
  sandbox?: CommandSandbox,
  runExplorer?: RunExplorer,
) {
  const handlers = session.readOnly && !session.tools.some(tool => isFileReader(tool.id))
    ? new Map<string, ToolHandler>() : await createFileTools(session, workspace);
  handlers.set("context_search", createContextSearchTool(session));
  if (!session.readOnly && typeof workspace !== "string") {
    handlers.set("bash", createCommandTool(session, workspace, sandbox));
    handlers.set("test", createCommandTool(session, workspace, sandbox, "test"));
    handlers.set("context_compact", createContextCompactTool(session));
  }
  if (runExplorer && session.tools.some(tool => tool.id === "delegate")) {
    handlers.set("delegate", createDelegateTool(session, workspace, runExplorer));
  }
  for (const tool of session.tools) {
    if (tool.type !== "native" || isBuiltinToolId(tool.id)) continue;
    const registered = session.toolRegistry?.get(tool.id);
    if (registered && (!session.readOnly || registered.readOnly)) handlers.set(tool.id, registered.bind(session));
  }
  return handlers;
}
