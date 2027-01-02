import type { ToolExposure } from "@arcbase/core";
import type { ContextPart } from "./context.js";
import type { ToolHandler, ToolWorkspace } from "./execution.js";
import { evaluatePolicy } from "./policy.js";
import type { HarnessSession } from "./session.js";
import { taskActivity, type StopReason } from "./task.js";

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: {
    readonly type: "object";
    readonly properties: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
    readonly required: readonly string[];
    readonly additionalProperties: false;
  };
}

export interface ToolSelection {
  readonly adaptive?: readonly string[];
  readonly onDemand?: readonly string[];
}

export interface EligibleTool {
  readonly id: string;
  readonly group: string;
  readonly exposure: ToolExposure;
  readonly definition: ToolDefinition;
}

export type ToolEligibilityResult =
  | { readonly success: true; readonly tools: readonly EligibleTool[] }
  | { readonly success: false; readonly error: StopReason | "WORKTREE_CONFLICT" };

export type ToolDefinitionResult =
  | { readonly success: true; readonly data: ContextPart; readonly definitions: readonly ToolDefinition[]; readonly tokens: number }
  | { readonly success: false; readonly error: StopReason | "INVALID_TOOL_SOURCE" | "TOKEN_COUNT_FAILED" | "SOURCE_LIMIT" | "WORKTREE_CONFLICT" };

type DescribeTool = (canApprove: boolean) => ToolDefinition | undefined;
const descriptions = new WeakMap<ToolHandler, DescribeTool>();
const issued = new WeakMap<ContextPart, {
  readonly workspace: ToolWorkspace;
  readonly tokens: number;
  readonly definitions: readonly ToolDefinition[];
  readonly isCurrent: (task: HarnessSession["task"]) => boolean;
}>();

export function bindTool(
  handler: ToolHandler,
  binding: NonNullable<ToolHandler["binding"]>,
  describe: DescribeTool,
) {
  descriptions.set(handler, describe);
  return Object.freeze(Object.assign(handler, { binding: Object.freeze(binding) }));
}

export function defineTool(
  name: string,
  description: string,
  properties: ToolDefinition["parameters"]["properties"],
  required: readonly string[] = Object.keys(properties),
): ToolDefinition {
  return { name, description, parameters: { type: "object", properties, required, additionalProperties: false } };
}

export function freezeSchema(value: object) {
  for (const field of Object.values(value)) {
    if (field && typeof field === "object") freezeSchema(field);
  }
  Object.freeze(value);
}

export function toolPartReceipt(part: ContextPart) {
  return issued.get(part);
}

export function getEligibleTools(
  session: HarnessSession,
  handlers: ReadonlyMap<string, ToolHandler>,
  canApprove: boolean,
  resolveWorkspace: () => ToolWorkspace | undefined,
): ToolEligibilityResult {
  const stopped = session.task.stopReason();
  if (stopped) return { success: false, error: stopped };
  const workspace = resolveWorkspace();
  if (workspace === undefined) return { success: false, error: "WORKTREE_CONFLICT" };
  const tools: EligibleTool[] = [];
  const { usage, harness } = session;
  const limits = harness.guardrails.resources;
  if (usage.toolCalls < limits.maxToolCalls && usage.consecutiveFailures < limits.maxRepeatedFailures) {
    for (const tool of session.tools) {
      if (!tool.enabled || tool.type !== "native") continue;
      const handler = handlers.get(tool.id);
      if (!handler || handler.binding?.session !== session || handler.binding.toolId !== tool.id) continue;
      const decision = evaluatePolicy(session, tool.id, []);
      if (decision === "deny" || (decision === "require-approval" && !canApprove)) continue;
      const definition = descriptions.get(handler)?.(canApprove);
      if (!definition || definition.name !== tool.id) continue;
      if (!Object.isFrozen(definition)) freezeSchema(definition);
      const exposure = Object.freeze(tool.exposure ? { ...tool.exposure } : { strategy: "always" as const });
      tools.push(Object.freeze({ id: tool.id, group: tool.group, exposure, definition }));
    }
  }
  const interrupted = session.task.stopReason();
  if (interrupted) return { success: false, error: interrupted };
  if (resolveWorkspace() !== workspace) return { success: false, error: "WORKTREE_CONFLICT" };
  return { success: true, tools: Object.freeze(tools) };
}

function validSelection(value: ToolSelection) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.keys(value).every(key => key === "adaptive" || key === "onDemand") &&
    [value.adaptive, value.onDemand].every(ids => ids === undefined ||
      (Array.isArray(ids) && ids.every(id => typeof id === "string" && id.trim().length > 0)));
}

export function assembleToolDefinitions(
  session: HarnessSession,
  handlers: ReadonlyMap<string, ToolHandler>,
  eligibility: () => ToolEligibilityResult,
  resolveWorkspace: () => ToolWorkspace | undefined,
  selection?: ToolSelection,
): ToolDefinitionResult {
  const inventory = eligibility();
  if (!inventory.success) return inventory;
  const workspace = resolveWorkspace();
  if (workspace === undefined) return { success: false, error: "WORKTREE_CONFLICT" };
  const source = session.context.toolSource;
  if (!source || (selection !== undefined && !validSelection(selection))) {
    return { success: false, error: "INVALID_TOOL_SOURCE" };
  }

  const adaptive = selection?.adaptive === undefined ? undefined : new Set(selection.adaptive);
  const onDemand = new Set(selection?.onDemand);
  function exposed(tools: readonly EligibleTool[]) {
    if (taskActivity(session.task).agentLoop === "reporting") return [];
    return tools.filter(({ id, exposure }) => {
      switch (exposure.strategy) {
        case "always": return true;
        case "adaptive": return adaptive === undefined || adaptive.has(id);
        case "on-demand": return onDemand.has(id);
      }
    }).map(tool => tool.definition);
  }

  const definitions = exposed(inventory.tools);
  const bound = definitions.map(({ name }) => handlers.get(name));
  const text = JSON.stringify(definitions);
  let tokens: number;
  try {
    tokens = session.context.countTokens(text);
  } catch {
    return { success: false, error: "TOKEN_COUNT_FAILED" };
  }
  const interrupted = session.task.stopReason();
  if (interrupted) return { success: false, error: interrupted };
  if (resolveWorkspace() !== workspace) return { success: false, error: "WORKTREE_CONFLICT" };
  if (tokens > source.maxTokens) return { success: false, error: "SOURCE_LIMIT" };
  Object.freeze(definitions);
  const data = Object.freeze({ sourceId: source.id, text, kind: "text" });
  issued.set(data, {
    workspace,
    tokens,
    definitions,
    isCurrent(task) {
      if (session.task !== task || resolveWorkspace() !== workspace ||
          definitions.some(({ name }, i) => handlers.get(name) !== bound[i])) return false;
      const current = eligibility();
      return current.success && JSON.stringify(exposed(current.tools)) === text;
    },
  });
  return Object.freeze({ success: true, data, definitions, tokens });
}
