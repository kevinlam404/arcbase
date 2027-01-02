import { isDeepStrictEqual } from "node:util";
import { reusedResult } from "./observations.js";
import type { HistorySummary } from "./compaction.js";
import { completeTask, type CompletionResult } from "./completion.js";
import { createToolExecutor, type RequestApproval, type ToolError, type ToolHandler, type ToolOutput } from "./execution.js";
import { duplicateObservation, type HistoryEntry } from "./injection.js";
import { modelTurnsUsed, runModelTurn, type ModelTurnInput, type ModelTurnResult } from "./model-turn.js";
import { isRecord, type ModelIncompleteReason, type ModelProvider, type ModelToolCall } from "./model/provider.js";
import { containsCredential } from "./sensitive-data.js";
import { evaluatePolicy } from "./policy.js";
import { sessionChecks, type HarnessSession } from "./session.js";
import { taskActivity } from "./task.js";
import { taskMetrics } from "./metrics.js";
import { testCommand } from "./tools/command.js";
import { createSessionTools } from "./tools/registry.js";
import type { CommandSandbox } from "./tools/sandbox.js";
import { ownsCompletion, type TaskWorktree } from "./worktree.js";

export interface AgentLoopOptions {
  readonly filterToolOutput?: (tool: string, input: unknown, output: ToolOutput) => ToolOutput;
  readonly validateReport?: (report: string, execute: ReturnType<typeof createToolExecutor>) =>
    string | undefined | Promise<string | undefined>;
  readonly onToolResult?: (name: string, status: string) => void;
  readonly sandbox?: CommandSandbox;
  readonly requestApproval?: RequestApproval;
  readonly historySourceId?: string;
  readonly toolResultsSourceId?: string;
}

type FailedTurn = Extract<ModelTurnResult, { success: false }>;
type AgentError = FailedTurn["error"] | ToolError | "VERIFICATION_REQUIRED" | "MODEL_REFUSED" | "MODEL_INCOMPLETE";

interface ConversationSuccess {
  readonly success: true;
  readonly text: string;
  readonly turns: number;
  readonly summaries: readonly HistorySummary[];
}

interface ConversationFailure {
  readonly success: false;
  readonly error: AgentError;
  readonly turns: number;
  readonly summaries: readonly HistorySummary[];
  readonly incompleteReason?: ModelIncompleteReason;
}

export type AgentLoopResult =
  | (ConversationSuccess & { readonly verification: Extract<CompletionResult, { success: true }> })
  | (ConversationFailure & { readonly verification?: Extract<CompletionResult, { success: false }> });

type FinishConversation<T> =
  | { kind: "complete"; details: T }
  | { kind: "retry"; feedback: string }
  | { kind: "blocked"; error: AgentError };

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
  if (typeof worktree === "string") {
    return { success: false, error: "WORKTREE_CONFLICT", turns: 0, summaries: [] };
  }
  let failure: Extract<CompletionResult, { success: false }> | undefined;
  const result = await runConversation(session, worktree, provider, input, options, async () => {
    const verification = await completeTask(session, worktree, options.sandbox, options.requestApproval);
    if (verification.success) return { kind: "complete", details: { verification } };
    failure = verification;
    if (verification.error !== "VERIFICATION_REQUIRED") return { kind: "blocked", error: verification.error };
    if (verification.results.some(check => verification.blockers.includes(check.id) &&
        "error" in check && check.error === "SANDBOX_UNAVAILABLE")) {
      return { kind: "blocked", error: "SANDBOX_UNAVAILABLE" };
    }
    return { kind: "retry", feedback: verificationFeedback(verification) };
  }, false);
  return result.success || !failure ? result : { ...result, verification: failure };
}

export async function runReadOnlyTask(
  session: HarnessSession,
  workspace: string,
  provider: ModelProvider,
  input: ModelTurnInput,
  options: AgentLoopOptions = {},
): Promise<ConversationSuccess | ConversationFailure> {
  const safe = session.tools.every(session.permitsReadOnlyTool);
  if (typeof workspace !== "string" || !workspace || !session.readOnly || !safe) {
    return { success: false, error: "POLICY_DENIED", turns: 0, summaries: [] };
  }
  if (sessionChecks(session).some(check => check.required)) {
    return { success: false, error: "VERIFICATION_REQUIRED", turns: 0, summaries: [] };
  }
  return runConversation(session, workspace, provider, input, options, finishReport(session, options.validateReport), false);
}

function finishReport(session: HarnessSession, validate?: AgentLoopOptions["validateReport"]) {
  let retries = 0;
  return async (text: string, execute: ReturnType<typeof createToolExecutor>) => {
    const stopped = session.task.stopReason();
    if (stopped) return { kind: "blocked", error: stopped } as const;
    const activity = taskActivity(session.task);
    let feedback;
    activity.validatingReport = true;
    try {
      feedback = await validate?.(text, execute);
    } finally {
      delete activity.validatingReport;
    }
    const interrupted = session.task.stopReason();
    if (interrupted) return { kind: "blocked", error: interrupted } as const;
    if (feedback !== undefined) {
      taskMetrics(session).reportRetries++;
      if (++retries >= session.harness.guardrails.resources.maxRepeatedFailures) {
        return { kind: "blocked", error: "VERIFICATION_REQUIRED" } as const;
      }
      return { kind: "retry", feedback } as const;
    }
    taskActivity(session.task).finish();
    return { kind: "complete", details: {} } as const;
  };
}

async function runConversation<T extends object>(
  session: HarnessSession,
  worktree: TaskWorktree | string,
  provider: ModelProvider,
  input: ModelTurnInput,
  options: AgentLoopOptions,
  finish: (text: string, execute: ReturnType<typeof createToolExecutor>) => Promise<FinishConversation<T>>,
  exploring: boolean,
): Promise<(ConversationSuccess & T) | ConversationFailure> {
  const { task } = session;
  const activity = taskActivity(task);
  let turns = 0;
  const summaries: HistorySummary[] = [];
  const blocked = (error: AgentError, incompleteReason?: ModelIncompleteReason): ConversationFailure => ({
    success: false, error, turns, summaries: Object.freeze(summaries),
    ...(incompleteReason && { incompleteReason }),
  });

  const stopped = task.stopReason();
  if (stopped) return blocked(stopped);
  if (activity.agentLoop || activity.active || activity.pending || activity.completion || activity.modelTurn) return blocked("TASK_BUSY");
  if (exploring !== (activity.budgetOwner !== task)) return blocked("POLICY_DENIED");
  if (typeof worktree !== "string") {
    if (exploring !== session.readOnly) return blocked("POLICY_DENIED");
    if (!exploring && !ownsCompletion(session, worktree)) return blocked("WORKTREE_CONFLICT");
  }
  if (!input || (input.history !== undefined && !Array.isArray(input.history))) return blocked("INVALID_CONTEXT");

  const historySources = session.harness.context.sources.filter(source => source.layer === "history");
  const messageSource = options.historySourceId ?? historySources.find(source => source.id === "session-history")?.id ?? historySources[0]?.id;
  const toolSource = options.toolResultsSourceId ?? historySources.find(source => source.id === "recent-tool-results")?.id ?? messageSource;
  const stateless = !historySources.length && session.readOnly && !session.tools.length &&
    !input.history?.length && !input.requiredToolCallIds?.length && !input.toolCallHistory?.length &&
    options.historySourceId === undefined && options.toolResultsSourceId === undefined;
  if (!stateless && ![messageSource, toolSource].every(id => id && historySources.some(source => source.id === id))) {
    return blocked("INVALID_CONTEXT");
  }
  const history: HistoryEntry[] = [...(input.history ?? [])];
  const turnInput = { ...input, history };
  let requiredToolCallIds = input.requiredToolCallIds;
  const toolCallHistory: (readonly ModelToolCall[])[] = [];
  const seenCalls = new Set(history.flatMap(entry => entry?.role === "tool" ? [entry.callId] : []));
  const { sandbox, requestApproval } = options;

  activity.agentLoop = "working";
  try {
    let handlers: Map<string, ToolHandler>;
    try {
      handlers = await createSessionTools(session, worktree, sandbox, exploring ? undefined :
        (child, assignment) => runConversation(child, worktree, provider, { task: assignment },
          {
            ...(options.filterToolOutput && { filterToolOutput: options.filterToolOutput }),
            ...(options.onToolResult && { onToolResult: options.onToolResult }),
          }, finishReport(child), true));
    } catch {
      return blocked(task.stopReason() ?? "TOOL_UNAVAILABLE");
    }
    const execute = createToolExecutor(session, handlers, requestApproval, undefined, true, options.filterToolOutput);
    if (session.tools.length) {
      if (!session.context.toolSource) return blocked("INVALID_TOOL_SOURCE");
      const initial = execute.getEligibleTools();
      if (!initial.success) return blocked(initial.error);
      const available = new Set(initial.tools.map(tool => tool.id));
      const missing = session.tools.some(tool => {
        if (available.has(tool.id) || (tool.type === "native" && tool.optional)) return false;
        const policy = evaluatePolicy(session, tool.id, []);
        return policy === "allow" || (policy === "require-approval" && !!requestApproval);
      });
      if (!available.size || missing) {
        return blocked("TOOL_UNAVAILABLE");
      }
    }
    const automaticChecks = new Set(sessionChecks(session).filter(check => check.required).map(check => check.commandId));
    function requestsVerification(call: ModelToolCall) {
      const { command } = call.arguments;
      return typeof command === "string" && Object.keys(call.arguments).length === 1 &&
        (call.name === "bash" || (call.name === "test" && command === testCommand)) && automaticChecks.has(command);
    }
    const observations = new Map<string, { call: ModelToolCall; data: unknown; removable: boolean }[]>();
    let repeatedTurns = 0;
    let retriedUnavailableTool = false;

    while (true) {
      const remaining = session.harness.guardrails.resources.maxTurns - modelTurnsUsed(session);
      if (remaining === 1 && (exploring || turns > 0)) activity.agentLoop = "reporting";
      const turn = await runModelTurn(session, execute, provider, {
        ...turnInput, ...(requiredToolCallIds !== undefined && { requiredToolCallIds }),
        ...(toolCallHistory.length && { toolCallHistory }),
      });
      if (!turn.success) {
        if (!messageSource || turn.error !== "TOOL_UNAVAILABLE" || retriedUnavailableTool || remaining <= 1) return blocked(turn.error);
        retriedUnavailableTool = true;
        turns++;
        toolCallHistory.length = 0;
        history.push({
          sourceId: messageSource, role: "assistant",
          text: "The previous request included an unavailable tool. No calls from it ran. Use only listed tools or report your findings.",
        });
        continue;
      }
      requiredToolCallIds = [];
      turns++;
      summaries.push(...turn.summaries);
      const { status, text, toolCalls, incompleteReason } = turn.data;
      if (status === "incomplete") return blocked("MODEL_INCOMPLETE", incompleteReason);
      if (status === "refused") return blocked("MODEL_REFUSED", incompleteReason);
      if (toolCalls.length) {
        if (!messageSource || !toolSource) return blocked("INVALID_CONTEXT");
        const calls = snapshotCalls(toolCalls, seenCalls);
        if (!calls) return blocked("INVALID_MODEL_RESPONSE");
        const metrics = taskMetrics(session);
        for (const call of calls) metrics.observeArguments(session, call);
        if (activity.pendingVerification && calls.every(requestsVerification)) {
          for (const call of calls) {
            metrics.tool(session, call.name).deferredToVerification++;
            seenCalls.add(call.id);
          }
          activity.agentLoop = "reporting";
          continue;
        }
        let repeated = true;
        const batch = new Set<string>();
        if (text.trim()) history.push({ sourceId: messageSource, role: "assistant", text });
        for (const call of calls) {
          const interrupted = task.stopReason();
          if (interrupted) return blocked(interrupted);
          if (exploring) {
            const current = session.assembleSystemInstructions();
            if (!current.success) return blocked(current.error);
          }
          const result = await execute(call.name, call.arguments);
          const reused = reusedResult(result);
          options.onToolResult?.(call.name, reused ? "reused" : result.success ? result.outputError ?? "completed" : result.error);
          if (!result.success && terminalToolErrors.has(result.error)) return blocked(result.error);
          let observation = result;
          if (call.name === "edit" || call.name === "write") {
            if (result.success && isRecord(result.data) && result.data.applied === true) {
              observations.clear();
              const { verification, verificationError } = result.data;
              if (verificationError || (Array.isArray(verification) && verification.some(check => check.status !== "passed"))) {
                delete activity.pendingVerification;
              } else if (automaticChecks.size) {
                activity.pendingVerification = true;
              }
            }
            repeated = false;
          } else if (result.success && !result.outputError) {
            const previous = observations.get(call.name) ?? [];
            const match = previous.find(entry => isDeepStrictEqual(entry.call.arguments, call.arguments));
            const same = match && isDeepStrictEqual(match.data, result.data);
            if (!same) repeated = false;
            if (reused && same && batch.has(match.call.id)) {
              observation = duplicateObservation(result, match.call.id);
            } else {
              if (reused && same && match.removable) {
                const prior = toolCallHistory.findIndex(group => group.length === 1 && group[0]?.id === match.call.id);
                const entry = history.findIndex(item => item.role === "tool" && item.callId === match.call.id);
                if (prior >= 0 && entry >= 0) {
                  history.splice(entry, 1);
                  toolCallHistory.splice(prior, 1);
                }
              }
              const next = { call, data: result.data, removable: calls.length === 1 && !text.trim() };
              if (match) Object.assign(match, next);
              else previous.push(next);
            }
            observations.set(call.name, previous);
          } else {
            observations.delete(call.name);
            repeated = false;
          }
          seenCalls.add(call.id);
          batch.add(call.id);
          history.push({ sourceId: toolSource, role: "tool", callId: call.id, arguments: call.arguments, result: observation });
        }
        requiredToolCallIds = calls.map(call => call.id);
        toolCallHistory.push(toolCalls);
        repeatedTurns = repeated ? repeatedTurns + 1 : 0;
        activity.agentLoop = repeatedTurns >= 2 ? "reporting" : repeated ? "repeating" : "working";
        continue;
      }

      if (session.readOnly && !text.trim()) return blocked("INVALID_MODEL_RESPONSE");
      const completion = await finish(text, execute);
      if (completion.kind === "complete") {
        return { success: true, text, turns, summaries: Object.freeze(summaries), ...completion.details };
      }
      if (completion.kind === "blocked") return blocked(completion.error);
      if (!messageSource) return blocked("VERIFICATION_REQUIRED");
      delete activity.pendingVerification;
      activity.agentLoop = "working";
      repeatedTurns = 0;
      observations.clear();
      toolCallHistory.length = 0;
      history.push({ sourceId: messageSource, role: "assistant", text: completion.feedback });
    }
  } catch {
    return blocked(task.stopReason() ?? "EXECUTION_FAILED");
  } finally {
    delete activity.pendingVerification;
    delete activity.agentLoop;
  }
}
