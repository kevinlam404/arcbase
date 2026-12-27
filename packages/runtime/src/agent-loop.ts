import type { HistorySummary } from "./compaction.js";
import { completeTask, type CompletionResult } from "./completion.js";
import { createToolExecutor, type RequestApproval, type ToolError } from "./execution.js";
import type { HistoryEntry } from "./injection.js";
import { runModelTurn, type ModelTurnInput, type ModelTurnResult } from "./model-turn.js";
import { isRecord, type ModelIncompleteReason, type ModelProvider, type ModelToolCall } from "./model/provider.js";
import { containsCredential } from "./sensitive-data.js";
import type { HarnessSession } from "./session.js";
import { taskActivity } from "./task.js";
import { createCommandTool } from "./tools/command.js";
import { createContextCompactTool } from "./tools/context-compact.js";
import { createContextSearchTool } from "./tools/context-search.js";
import { createFileTools } from "./tools/filesystem.js";
import type { CommandSandbox } from "./tools/sandbox.js";
import { ownsCompletion, type TaskWorktree } from "./worktree.js";

export interface AgentLoopOptions {
  readonly sandbox?: CommandSandbox;
  readonly requestApproval?: RequestApproval;
  readonly historySourceId?: string;
  readonly toolResultsSourceId?: string;
}

type FailedTurn = Extract<ModelTurnResult, { success: false }>;
type AgentError = FailedTurn["error"] | ToolError | "VERIFICATION_REQUIRED" | "MODEL_REFUSED" | "MODEL_INCOMPLETE";

export type AgentLoopResult =
  | {
      readonly success: true;
      readonly text: string;
      readonly turns: number;
      readonly summaries: readonly HistorySummary[];
      readonly verification: Extract<CompletionResult, { success: true }>;
    }
  | {
      readonly success: false;
      readonly error: AgentError;
      readonly turns: number;
      readonly summaries: readonly HistorySummary[];
      readonly verification?: Extract<CompletionResult, { success: false }>;
      readonly incompleteReason?: ModelIncompleteReason;
    };

const terminalToolErrors = new Set<ToolError>([
  "TASK_TIMEOUT", "TASK_CANCELLED", "TASK_COMPLETED", "TASK_BUSY", "WORKTREE_CONFLICT",
  "SANDBOX_CLEANUP_FAILED", "RECOVERY_REQUIRED", "FAILURE_LIMIT", "TOOL_CALL_LIMIT",
]);

function snapshotCalls(calls: readonly ModelToolCall[], seen: ReadonlySet<string>): ModelToolCall[] | undefined {
  const snapshot: ModelToolCall[] = [];
  for (const { id, name, arguments: args } of calls) {
    if (seen.has(id)) return undefined;
    try {
      const copy: unknown = JSON.parse(JSON.stringify(args));
      if (!isRecord(copy)) return undefined;
      snapshot.push({ id, name, arguments: copy });
    } catch {
      return undefined;
    }
  }
  return snapshot;
}

function verificationFeedback(verification: Extract<CompletionResult, { success: false }>) {
  return JSON.stringify({
    type: "verification-feedback",
    blockers: verification.blockers,
    checks: verification.results.filter(result => result.status !== "passed").map(result => {
      const { id, status } = result;
      if ("error" in result) return { id, status, error: result.error };
      const details = (result.output.stderr || result.output.stdout).trim();
      return {
        id, status, exitCode: result.output.exitCode,
        ...(details && !containsCredential(details) && { details: details.slice(0, 400) }),
      };
    }),
  });
}

export async function runAgentLoop(
  session: HarnessSession,
  worktree: TaskWorktree,
  provider: ModelProvider,
  input: ModelTurnInput,
  options: AgentLoopOptions = {},
): Promise<AgentLoopResult> {
  const { task } = session;
  const activity = taskActivity(task);
  let turns = 0;
  const summaries: HistorySummary[] = [];
  let failure: Extract<CompletionResult, { success: false }> | undefined;
  const blocked = (error: AgentError, incompleteReason?: ModelIncompleteReason): AgentLoopResult => ({
    success: false, error, turns, summaries: Object.freeze(summaries),
    ...(failure && { verification: failure }), ...(incompleteReason && { incompleteReason }),
  });

  const stopped = task.stopReason();
  if (stopped) return blocked(stopped);
  if (activity.agentLoop || activity.active || activity.pending || activity.completion || activity.modelTurn) return blocked("TASK_BUSY");
  if (session.readOnly) return blocked("POLICY_DENIED");
  if (!ownsCompletion(session, worktree)) return blocked("WORKTREE_CONFLICT");
  if (!input || (input.history !== undefined && !Array.isArray(input.history))) return blocked("INVALID_CONTEXT");

  const historySources = session.harness.context.sources.filter(source => source.layer === "history");
  const messageSource = options.historySourceId ?? historySources.find(source => source.id === "session-history")?.id ?? historySources[0]?.id;
  const toolSource = options.toolResultsSourceId ?? historySources.find(source => source.id === "recent-tool-results")?.id ?? messageSource;
  if (!messageSource || !toolSource || ![messageSource, toolSource].every(id => historySources.some(source => source.id === id))) {
    return blocked("INVALID_CONTEXT");
  }
  const history: HistoryEntry[] = [...(input.history ?? [])];
  const turnInput = { ...input, history };
  let requiredToolCallIds = input.requiredToolCallIds;
  const seenCalls = new Set(history.flatMap(entry => entry?.role === "tool" ? [entry.callId] : []));
  const { sandbox, requestApproval } = options;

  activity.agentLoop = true;
  try {
    const handlers = await createFileTools(session, worktree);
    handlers.set("bash", createCommandTool(session, worktree, sandbox));
    handlers.set("test", createCommandTool(session, worktree, sandbox, "test"));
    handlers.set("context_search", createContextSearchTool(session));
    handlers.set("context_compact", createContextCompactTool(session));
    const execute = createToolExecutor(session, handlers, requestApproval);

    while (true) {
      const turn = await runModelTurn(session, execute, provider, {
        ...turnInput, ...(requiredToolCallIds !== undefined && { requiredToolCallIds }),
      });
      if (!turn.success) return blocked(turn.error);
      requiredToolCallIds = [];
      turns++;
      summaries.push(...turn.summaries);
      const { status, text, toolCalls, incompleteReason } = turn.data;
      if (status === "incomplete") return blocked("MODEL_INCOMPLETE", incompleteReason);
      if (status === "refused") return blocked("MODEL_REFUSED", incompleteReason);
      if (toolCalls.length) {
        const calls = snapshotCalls(toolCalls, seenCalls);
        if (!calls) return blocked("INVALID_MODEL_RESPONSE");
        if (text.trim()) history.push({ sourceId: messageSource, role: "assistant", text });
        for (const call of calls) {
          const interrupted = task.stopReason();
          if (interrupted) return blocked(interrupted);
          const result = await execute(call.name, call.arguments);
          if (!result.success && terminalToolErrors.has(result.error)) return blocked(result.error);
          seenCalls.add(call.id);
          history.push({ sourceId: toolSource, role: "tool", callId: call.id, arguments: call.arguments, result });
        }
        requiredToolCallIds = calls.map(call => call.id);
        continue;
      }

      const verification = await completeTask(session, worktree, sandbox, requestApproval);
      if (verification.success) {
        return { success: true, text, turns, summaries: Object.freeze(summaries), verification };
      }
      failure = verification;
      if (verification.error !== "VERIFICATION_REQUIRED") return blocked(verification.error);
      if (verification.results.some(result => verification.blockers.includes(result.id) &&
          "error" in result && result.error === "SANDBOX_UNAVAILABLE")) return blocked("SANDBOX_UNAVAILABLE");
      history.push({ sourceId: messageSource, role: "assistant", text: verificationFeedback(verification) });
    }
  } catch {
    return blocked(task.stopReason() ?? "EXECUTION_FAILED");
  } finally {
    delete activity.agentLoop;
  }
}
