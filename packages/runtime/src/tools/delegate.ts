import { isDeepStrictEqual } from "node:util";
import { isFileReader } from "@arcbase/core";
import { ToolRequestError, type ToolHandler } from "../execution.js";
import { modelTurnsUsed } from "../model-turn.js";
import { isRecord } from "../model/provider.js";
import { containsCredential } from "../sensitive-data.js";
import { createReadOnlyChildSession, type HarnessSession } from "../session.js";
import { taskActivity } from "../task.js";
import { bindTool, defineTool } from "../tool-definitions.js";
import { worktreeChanges, type TaskWorktree } from "../worktree.js";

const maxAssignmentLength = 2_000;
const maxFindingsTokens = 1_200;

export type RunExplorer = (session: HarnessSession, assignment: string) => Promise<
  { readonly success: true; readonly text: string } | { readonly success: false; readonly error: string }
>;

function explorerAvailable(parent: HarnessSession) {
  const mode = parent.harness.domain.modes.explore;
  return mode?.readOnly === true && mode.tools.length > 0 &&
    mode.tools.every(isFileReader);
}

function explorerSession(parent: HarnessSession, hasAccess: () => boolean) {
  const harness = parent.harness;
  const { resources } = harness.guardrails;
  const { usage } = parent.context;
  const usedInput = usage.inputTokens + usage.unconfirmedInputTokens;
  const usedOutput = usage.outputTokens + usage.unconfirmedOutputTokens;
  const usedTurns = modelTurnsUsed(parent);
  const usedTools = parent.usage.toolCalls;

  const input = Math.min(20_000, Math.floor(Math.min(usage.remainingInputTokens, resources.maxInputTokens - usedInput) / 2));
  const output = Math.min(4_000, Math.floor(Math.min(usage.remainingOutputTokens, resources.maxOutputTokens - usedOutput) / 2));
  const turns = Math.min(4, Math.floor((resources.maxTurns - usedTurns) / 2));
  const tools = Math.min(8, Math.floor((resources.maxToolCalls - usedTools) / 2));
  if (input <= 0) return { success: false, error: "INPUT_LIMIT" } as const;
  if (output <= 0) return { success: false, error: "OUTPUT_LIMIT" } as const;
  if (turns <= 0) return { success: false, error: "TURN_LIMIT" } as const;
  if (tools <= 0) return { success: false, error: "TOOL_CALL_LIMIT" } as const;

  const created = createReadOnlyChildSession(parent, {
    ...harness,
    context: {
      ...harness.context,
      reservedOutputTokens: Math.min(harness.context.reservedOutputTokens, output, maxFindingsTokens),
    },
    guardrails: {
      ...harness.guardrails,
      resources: {
        ...resources,
        maxTurns: usedTurns + turns,
        maxToolCalls: usedTools + tools,
        maxInputTokens: usedInput + input,
        maxOutputTokens: usedOutput + output,
      },
    },
  }, "explore", tool => tool.type === "native" && isFileReader(tool.id), hasAccess);
  return created.success ? created : { success: false, error: created.error.code } as const;
}

export function createDelegateTool(parent: HarnessSession, worktree: TaskWorktree | string, runExplorer: RunExplorer) {
  const toolId = "delegate";
  const definition = defineTool(toolId, "Ask a read-only explorer a focused workspace question and receive evidence with file and line references.", {
    role: { type: "string", enum: ["explore"] },
    task: { type: "string", minLength: 1, maxLength: maxAssignmentLength },
  });
  const activity = taskActivity(parent.task);
  const prepare: ToolHandler = input => {
    if (!explorerAvailable(parent)) throw new ToolRequestError("TOOL_UNAVAILABLE");
    if (!isRecord(input) || Object.keys(input).some(key => key !== "role" && key !== "task") ||
        input.role !== "explore" || typeof input.task !== "string" || !input.task.trim() ||
        input.task.length > maxAssignmentLength) throw new ToolRequestError("INVALID_INPUT");
    const assignment = input.task.trim();
    if (containsCredential(assignment)) throw new ToolRequestError("POLICY_DENIED");
    return {
      actions: ["agent.explore"],
      summary: "Delegate a read-only investigation",
      awaitCleanup: true,
      isFailure: output => isRecord(output) && output.status === "blocked",
      async run(signal, recheckAccess) {
        recheckAccess?.();
        if (activity.delegating || activity.active !== 1) throw new ToolRequestError("TASK_BUSY");
        if (!explorerAvailable(parent)) throw new ToolRequestError("TOOL_UNAVAILABLE");
        if (typeof worktree !== "string") worktreeChanges(worktree, parent);
        const permissions = () => ({
          guardrails: parent.harness.guardrails,
          mode: parent.harness.domain.modes.explore,
          tools: parent.tools,
        });
        const granted = structuredClone(permissions());
        function hasAccess() {
          if (signal.aborted || !isDeepStrictEqual(granted, permissions())) return false;
          try {
            recheckAccess?.();
            if (typeof worktree !== "string") worktreeChanges(worktree, parent);
            return true;
          } catch {
            return false;
          }
        }
        const created = explorerSession(parent, hasAccess);
        if (!created.success) return { role: "explore", status: "blocked", error: created.error };

        const child = created.data;
        activity.delegating = true;
        const cancel = child.task.cancel;
        signal.addEventListener("abort", cancel, { once: true });
        try {
          signal.throwIfAborted();
          const result = await runExplorer(child, assignment);
          signal.throwIfAborted();
          recheckAccess?.();
          if (typeof worktree !== "string") worktreeChanges(worktree, parent);
          if (!isDeepStrictEqual(granted, permissions())) {
            return { role: "explore", status: "blocked", error: "POLICY_DENIED" };
          }
          if (!result.success) return { role: "explore", status: "blocked", error: result.error };
          const findings = result.text.trim();
          if (containsCredential(findings)) throw new ToolRequestError("POLICY_DENIED");
          const output = { role: "explore", status: "completed", findings };
          let tokens: number;
          try {
            tokens = parent.context.countTokens(JSON.stringify(output));
          } catch {
            throw new ToolRequestError("TOKEN_COUNT_FAILED");
          }
          if (tokens > Math.min(parent.context.maxToolOutputTokens, maxFindingsTokens)) {
            throw new ToolRequestError("OUTPUT_TOO_LARGE");
          }
          return output;
        } finally {
          signal.removeEventListener("abort", cancel);
          cancel();
          delete activity.delegating;
        }
      },
    };
  };
  const binding = typeof worktree === "string" ? { session: parent, toolId } : { session: parent, toolId, worktree };
  return bindTool(prepare, binding, () => explorerAvailable(parent) ? definition : undefined);
}
