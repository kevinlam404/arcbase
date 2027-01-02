import { isDeepStrictEqual } from "node:util";
import { isReadOnlyTool, type Result } from "@arcbase/core";
import { evaluatePolicy, evaluateVerificationPolicy } from "./policy.js";
import { recordToolResult } from "./injection.js";
import { assembleToolDefinitions, getEligibleTools, type ToolSelection } from "./tool-definitions.js";
import type { HarnessSession } from "./session.js";
import { taskActivity, type StopReason } from "./task.js";
import { taskMetrics, type ToolCounts } from "./metrics.js";
import { createObservationStore, type ObservationValidity } from "./observations.js";
import type { SandboxRequest } from "./tools/sandbox.js";
import type { TaskWorktree } from "./worktree.js";

export type ToolOutput =
  | string
  | number
  | boolean
  | null
  | readonly ToolOutput[]
  | { readonly [key: string]: ToolOutput };

type CommandDispatch = (digest: string, request: SandboxRequest) => void;
type OutputFilter = (tool: string, input: unknown, output: ToolOutput) => ToolOutput;

export interface PreparedCall {
  readonly reuse?: ObservationValidity;
  readonly awaitCleanup?: boolean;
  readonly committedOutput?: ToolOutput | undefined;
  readonly isFailure?: (output: ToolOutput) => boolean;
  readonly actions: readonly string[];
  readonly summary: string;
  readonly prepareApproval?: (signal: AbortSignal) => Promise<string>;
  readonly run: (signal: AbortSignal, recheckAccess?: () => void, onDispatch?: CommandDispatch) => Promise<ToolOutput>;
  readonly afterSuccess?: (
    output: ToolOutput,
    handlers: ReadonlyMap<string, ToolHandler>,
    requestApproval?: RequestApproval,
  ) => Promise<ToolOutput>;
}

export interface ToolHandler {
  (input: unknown): PreparedCall;
  readonly binding?: {
    readonly session: HarnessSession;
    readonly toolId: string;
    readonly worktree?: TaskWorktree;
    readonly workspaceRoot?: string;
  };
}

export type RequestApproval = (request: {
  readonly signal: AbortSignal;
  readonly toolId: string;
  readonly actions: readonly string[];
  readonly summary: string;
}) => Promise<boolean>;

export class ToolRequestError extends Error {
  constructor(readonly code:
    | "INVALID_INPUT"
    | "SANDBOX_UNAVAILABLE"
    | "SANDBOX_CLEANUP_FAILED"
    | "COMMAND_TIMEOUT"
    | "PROCESS_LIMIT"
    | "TOOL_UNAVAILABLE"
    | "WORKTREE_CONFLICT"
    | "FAILURE_LIMIT"
    | "APPROVAL_REQUIRED"
    | "POLICY_DENIED"
    | "INPUT_TOO_LARGE"
    | "INPUT_LIMIT"
    | "OUTPUT_LIMIT"
    | "CONTEXT_LIMIT"
    | "TASK_BUSY"
    | "OUTPUT_TOO_LARGE"
    | "TOKEN_COUNT_FAILED"
    | "CHANGE_LIMIT"
    | "DELETION_LIMIT"
    | "FILE_LIMIT"
    | "ATOMIC_REPLACE_UNAVAILABLE"
    | "FILE_CHANGED"
    | "RECOVERY_REQUIRED"
    | "EDIT_NOT_FOUND"
    | "EDIT_AMBIGUOUS"
  ) {
    super(code);
  }
}

export type ToolError =
  | StopReason
  | ToolRequestError["code"]
  | "TOOL_CALL_LIMIT"
  | "APPROVAL_REJECTED"
  | "APPROVAL_FAILED"
  | "EXECUTION_FAILED";

export type ToolResult =
  | (Result<ToolOutput, { error: ToolError }> & { readonly outputError?: never })
  | {
      readonly success: true;
      readonly data: null;
      readonly outputError: "OUTPUT_TOO_LARGE" | "INVALID_OUTPUT";
    };

function deliverOutput(data: ToolOutput, maxBytes: number): ToolResult {
  const invalid: ToolResult = { success: true, data: null, outputError: "INVALID_OUTPUT" };
  try {
    const output = typeof data === "string" ? data : JSON.stringify(data);
    if (output === undefined) return invalid;

    if (Buffer.byteLength(output, "utf8") > maxBytes) {
      return { success: true, data: null, outputError: "OUTPUT_TOO_LARGE" };
    }

    if (typeof data === "string") return { success: true, data };

    const snapshot: ToolOutput = JSON.parse(output);
    return isDeepStrictEqual(snapshot, data) ? { success: true, data: snapshot } : invalid;
  } catch {
    return invalid;
  }
}

export type ToolWorkspace = TaskWorktree | string | symbol;

export function createToolExecutor(
  session: HarnessSession,
  handlers: ReadonlyMap<string, ToolHandler>,
  requestApproval?: RequestApproval,
  onDispatch?: CommandDispatch,
  resetFailuresOnSuccess = true,
  filter?: OutputFilter,
) {
  return createExecutor(session, handlers, requestApproval, onDispatch, resetFailuresOnSuccess, undefined, filter);
}

export function createVerificationExecutor(
  session: HarnessSession,
  handlers: ReadonlyMap<string, ToolHandler>,
  requestApproval: RequestApproval | undefined,
  onDispatch: CommandDispatch,
  resetFailuresOnSuccess: boolean,
  commands: ReadonlySet<string>,
) {
  return createExecutor(session, handlers, requestApproval, onDispatch, resetFailuresOnSuccess, commands);
}

function createExecutor(
  session: HarnessSession,
  handlers: ReadonlyMap<string, ToolHandler>,
  requestApproval: RequestApproval | undefined,
  onDispatch: CommandDispatch | undefined,
  resetFailuresOnSuccess: boolean,
  verificationCommands?: ReadonlySet<string>,
  filter?: OutputFilter,
) {
  let workspace: TaskWorktree | string | undefined;
  const observations = createObservationStore();

  const unbound = Symbol();
  function resolveWorkspace(): ToolWorkspace | undefined {
    let selected = workspace;
    for (const handler of handlers.values()) {
      const binding = handler.binding;
      const target = binding?.worktree ?? binding?.workspaceRoot;
      if (target === undefined) continue;
      if (selected !== undefined && target !== selected) return undefined;
      selected = target;
    }
    workspace = selected;
    return selected ?? unbound;
  }
  resolveWorkspace();

  function executionFailure(error: unknown): ToolResult {
    if (error instanceof ToolRequestError &&
        (error.code === "SANDBOX_CLEANUP_FAILED" || error.code === "COMMAND_TIMEOUT")) {
      return { success: false, error: error.code };
    }
    const interrupted = session.task.stopReason();
    if (interrupted) return { success: false, error: interrupted };
    if (error instanceof ToolRequestError) {
      return { success: false, error: error.code };
    }

    session.usage.consecutiveFailures++;
    return { success: false, error: "EXECUTION_FAILED" };
  }

  async function executeTool(toolId: string, input: unknown): Promise<ToolResult> {
    const activity = taskActivity(session.task);
    const metrics = taskMetrics(session).tool(session, toolId);
    metrics.attempts++;
    if (activity.modelTurn || activity.delegating || (activity.completion && activity.completion !== handlers)) {
      metrics.blocked++;
      return recordToolResult(session.task, workspace ?? unbound, toolId, { success: false, error: "TASK_BUSY" });
    }
    const started = performance.now();
    activity.active++;
    try {
      const target = resolveWorkspace();
      const outcome = { failed: false, started: false };
      const result = await execute(toolId, input, target, outcome, metrics);
      if (!outcome.started && !result.success) metrics.blocked++;
      else if (!result.success || result.outputError || outcome.failed) metrics.failed++;
      return recordToolResult(session.task, target ?? unbound, toolId, result, outcome.failed);
    } finally {
      metrics.elapsedMs += performance.now() - started;
      activity.active--;
    }
  }

  const eligibility = () => getEligibleTools(session, handlers, typeof requestApproval === "function", resolveWorkspace);
  return Object.assign(executeTool, {
    getEligibleTools: eligibility,
    assembleToolDefinitions: (selection?: ToolSelection) => assembleToolDefinitions(session, handlers, eligibility, resolveWorkspace, selection),
  });

  async function execute(
    toolId: string,
    input: unknown,
    target: ToolWorkspace | undefined,
    outcome: { failed: boolean; started: boolean },
    metrics: ToolCounts,
  ): Promise<ToolResult> {
    const { usage, task } = session;
    const stopped = task.stopReason();
    if (stopped) return { success: false, error: stopped };
    if (target === undefined) return { success: false, error: "WORKTREE_CONFLICT" };

    const limits = session.harness.guardrails.resources;

    if (usage.toolCalls >= limits.maxToolCalls) {
      return { success: false, error: "TOOL_CALL_LIMIT" };
    }

    if (usage.consecutiveFailures >= limits.maxRepeatedFailures) {
      return { success: false, error: "FAILURE_LIMIT" };
    }

    usage.toolCalls++;

    const tool = session.tools.find(tool => tool.id === toolId);
    const prepare = handlers.get(toolId);

    if (!prepare || (!verificationCommands && (!tool?.enabled || tool.type !== "native"))) {
      return { success: false, error: "TOOL_UNAVAILABLE" };
    }
    const { binding } = prepare;
    if (verificationCommands && (!binding?.worktree || (toolId !== "bash" && toolId !== "test"))) {
      return { success: false, error: "POLICY_DENIED" };
    }
    if (binding && (binding.session !== session || binding.toolId !== toolId)) {
      return { success: false, error: "TOOL_UNAVAILABLE" };
    }

    let call: PreparedCall;
    let args: unknown;

    try {
      args = structuredClone(input);
      call = prepare(args);
    } catch (error) {
      return { success: false, error: error instanceof ToolRequestError ? error.code : "INVALID_INPUT" };
    }

    const run = call.run.bind(call);
    const actions = Object.freeze([...call.actions]);
    if (verificationCommands && (actions.length !== 1 || !verificationCommands.has(actions[0]!))) {
      return { success: false, error: "POLICY_DENIED" };
    }
    const policy = verificationCommands ? evaluateVerificationPolicy : evaluatePolicy;
    const decision = policy(session, toolId, actions);

    if (decision === "deny") {
      return { success: false, error: "POLICY_DENIED" };
    }

    function recheck(): ToolRequestError["code"] | undefined {
      if (resolveWorkspace() !== target) return "WORKTREE_CONFLICT";
      if (handlers.get(toolId) !== prepare) return "TOOL_UNAVAILABLE";
      const current = policy(session, toolId, actions);
      if (current === "deny") return "POLICY_DENIED";
      if (current === "require-approval" && decision !== "require-approval") return "APPROVAL_REQUIRED";
      if (usage.consecutiveFailures >= limits.maxRepeatedFailures) return "FAILURE_LIMIT";
    }

    if (decision === "require-approval") {
      let summary = call.summary;
      if (call.prepareApproval) {
        try {
          summary = await task.wait(call.prepareApproval.bind(call));
        } catch (error) {
          return executionFailure(error);
        }

        const blocked = recheck();
        if (blocked) return { success: false, error: blocked };
      }

      if (!requestApproval) {
        return { success: false, error: "APPROVAL_REQUIRED" };
      }

      try {
        const approved = await task.wait(signal => {
          metrics.approvals++;
          return requestApproval({ signal, toolId, actions, summary });
        });

        if (approved !== true) {
          return { success: false, error: "APPROVAL_REJECTED" };
        }
      } catch {
        return { success: false, error: task.stopReason() ?? "APPROVAL_FAILED" };
      }

      const blocked = recheck();
      if (blocked) return { success: false, error: blocked };
    }

    const verification = verificationCommands !== undefined || taskActivity(task).validatingReport;
    const reuse = call.reuse && !verification && !call.afterSuccess && !call.isFailure && tool &&
      isReadOnlyTool(tool, session.toolRegistry?.get(toolId)?.readOnly) ? call.reuse : undefined;
    const prior = reuse && observations.find(toolId, prepare, args);
    if (prior) {
      let current = false;
      try {
        current = await task.wait(signal => prior.validity.current(signal));
      } catch {
        const stop = task.stopReason();
        if (stop) return { success: false, error: stop };
      }
      const blocked = recheck();
      if (blocked) return { success: false, error: blocked };
      if (current === true) {
        const result = deliver(prior.data);
        if (result.success && !result.outputError) {
          if (resetFailuresOnSuccess) usage.consecutiveFailures = 0;
          observations.hit(prior, result);
          metrics.reused++;
        }
        return result;
      }
      observations.discard(prior);
      metrics.invalidated++;
    }

    let data: ToolOutput;
    try {
      data = await task.wait(signal => {
        outcome.started = true;
        metrics.executions++;
        if (verification) metrics.verificationExecutions++;
        return run(signal, () => {
          const blocked = recheck();
          if (blocked) throw new ToolRequestError(blocked);
        }, onDispatch);
      }, call.awaitCleanup);
    } catch (error) {
      if (error !== "TASK_TIMEOUT" && error !== "TASK_CANCELLED") return executionFailure(error);
      const committed = call.committedOutput;
      if (committed === undefined || task.stopReason() !== error) return executionFailure(error);
      data = committed;
    }

    try {
      outcome.failed = call.isFailure?.(data) ?? false;
      if (usage.consecutiveFailures < limits.maxRepeatedFailures) {
        if (outcome.failed) usage.consecutiveFailures++;
        else if (resetFailuresOnSuccess && !call.afterSuccess) usage.consecutiveFailures = 0;
      }
      if (call.afterSuccess) {
        data = await call.afterSuccess(data, handlers, requestApproval);
        if (data && typeof data === "object") {
          outcome.failed ||= "verificationError" in data || ("verification" in data &&
            Array.isArray(data.verification) && data.verification.some(check => check?.status !== "passed"));
        }
      }
    } catch (error) {
      return executionFailure(error);
    }

    const delivered = deliver(data);
    if (reuse && delivered.success && !delivered.outputError && isDeepStrictEqual(data, delivered.data)) {
      observations.save({ tool: toolId, handler: prepare, input: args, data: delivered.data, validity: reuse });
    }
    return delivered;

    function deliver(output: ToolOutput): ToolResult {
      const result = deliverOutput(output, limits.maxToolOutputBytes);
      if (!filter || !result.success || result.outputError) return result;
      try {
        return deliverOutput(filter(toolId, input, result.data), limits.maxToolOutputBytes);
      } catch (error) {
        return executionFailure(error);
      }
    }
  }
}
