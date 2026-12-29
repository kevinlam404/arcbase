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

function freezeSchema(value: object) {
  for (const field of Object.values(value)) {
    if (field && typeof field === "object") freezeSchema(field);
  }
  Object.freeze(value);
}

export function toolPartReceipt(part: ContextPart) {
  return issued.get(part);
}

export function assembleToolDefinitions(
  session: HarnessSession,
  handlers: ReadonlyMap<string, ToolHandler>,
  canApprove: boolean,
  resolveWorkspace: () => ToolWorkspace | undefined,
): ToolDefinitionResult {
  const stopped = session.task.stopReason();
  if (stopped) return { success: false, error: stopped };
  const workspace = resolveWorkspace();
  if (workspace === undefined) return { success: false, error: "WORKTREE_CONFLICT" };
  const source = session.context.toolSource;
  if (!source) return { success: false, error: "INVALID_TOOL_SOURCE" };

  function available() {
    const definitions: ToolDefinition[] = [];
    if (taskActivity(session.task).agentLoop === "reporting") return definitions;
    const { usage, harness } = session;
    const limits = harness.guardrails.resources;
    if (usage.toolCalls >= limits.maxToolCalls || usage.consecutiveFailures >= limits.maxRepeatedFailures) {
      return definitions;
    }
    for (const tool of session.tools) {
      if (!tool.enabled || tool.type !== "native") continue;
      const handler = handlers.get(tool.id);
      if (!handler || handler.binding?.session !== session || handler.binding.toolId !== tool.id) continue;
      const decision = evaluatePolicy(session, tool.id, []);
      if (decision === "deny" || (decision === "require-approval" && !canApprove)) continue;
      const definition = descriptions.get(handler)?.(canApprove);
      if (definition) definitions.push(definition);
    }
    return definitions;
  }

  const definitions = available();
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
  freezeSchema(definitions);
  const data = Object.freeze({ sourceId: source.id, text, kind: "text" });
  issued.set(data, {
    workspace,
    tokens,
    definitions,
    isCurrent: task => session.task === task && resolveWorkspace() === workspace &&
      definitions.every(({ name }, i) => handlers.get(name) === bound[i]) &&
      JSON.stringify(available()) === text,
  });
  return Object.freeze({ success: true, data, definitions, tokens });
}
