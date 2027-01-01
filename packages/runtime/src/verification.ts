import { VERIFICATION_TRIGGERS, type VerificationCheck, type VerificationTrigger } from "@arcbase/core";
import { createVerificationExecutor, ToolRequestError, type RequestApproval, type ToolError, type ToolHandler } from "./execution.js";
import { sessionChecks, type HarnessSession } from "./session.js";
import { taskActivity } from "./task.js";
import { createCommandTool, isSandboxResult, testCommand } from "./tools/command.js";
import type { CommandSandbox, SandboxRequest, SandboxResult } from "./tools/sandbox.js";
import { captureSnapshot } from "./tools/snapshot.js";
import { verifyWorktreeHead, worktreeChanges, type TaskWorktree } from "./worktree.js";

export type VerificationResult = VerificationCheck & (
  | { readonly status: "passed" | "failed"; readonly output: SandboxResult }
  | { readonly status: "not-run" | "error"; readonly error: ToolError | "INVALID_OUTPUT" }
);

export interface VerificationRun {
  readonly id: number;
  readonly trigger: VerificationTrigger;
  readonly worktreePath: string;
  readonly commit: string;
  readonly snapshotDigest: string | null;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly durationMs: number;
  readonly results: readonly VerificationResult[];
}

interface VerificationHistory {
  nextId: number;
  entries: { worktree: WeakRef<TaskWorktree>; run: VerificationRun }[];
}

const historyLimit = 40;
const histories = new WeakMap<HarnessSession, VerificationHistory>();
const dispatchedCommands = new WeakMap<VerificationResult, SandboxRequest>();

export function verifiedCommand(result: VerificationResult) {
  return dispatchedCommands.get(result);
}

export function listVerificationRuns(session: HarnessSession, worktree?: TaskWorktree): readonly VerificationRun[] {
  const entries = histories.get(session)?.entries ?? [];
  return Object.freeze(entries
    .filter(entry => worktree === undefined || entry.worktree.deref() === worktree)
    .map(entry => entry.run));
}

export function latestVerificationRun(session: HarnessSession, worktree: TaskWorktree, trigger: VerificationTrigger) {
  if (!worktree) return undefined;
  return histories.get(session)?.entries.findLast(entry =>
    entry.worktree.deref() === worktree && entry.run.trigger === trigger
  )?.run;
}

export async function runVerification(
  session: HarnessSession,
  worktree: TaskWorktree,
  trigger: VerificationTrigger,
  sandbox?: CommandSandbox,
  requestApproval?: RequestApproval,
): Promise<readonly VerificationResult[]> {
  const activity = taskActivity(session.task);
  const unavailable = session.task.stopReason() === "TASK_COMPLETED" ? "TASK_COMPLETED" :
    activity.completion ? "TASK_BUSY" : undefined;
  if (unavailable) {
    return sessionChecks(session).filter(check => check.trigger === trigger)
      .map(check => ({ ...check, status: "not-run", error: unavailable }));
  }
  activity.active++;
  try {
    return await runChecks(session, worktree, trigger, { sandbox }, requestApproval);
  } finally {
    activity.active--;
  }
}

interface VerificationSource {
  sandbox?: CommandSandbox | undefined;
  handlers?: ReadonlyMap<string, ToolHandler>;
  revision?: number;
  digest?: string;
  blocked?: ToolError;
}

export async function verifyModification(
  session: HarnessSession,
  worktree: TaskWorktree,
  revision: number,
  handlers: ReadonlyMap<string, ToolHandler>,
  requestApproval?: RequestApproval,
) {
  const results: VerificationResult[] = [];
  const source: VerificationSource = { handlers, revision };
  for (const trigger of ["after-edit", "after-change"] as const) {
    results.push(...await runChecks(session, worktree, trigger, source, requestApproval));
  }
  if (results.length && results.every(result => result.status === "passed") &&
      session.usage.consecutiveFailures < session.harness.guardrails.resources.maxRepeatedFailures) {
    session.usage.consecutiveFailures = 0;
  }
  return results.map(result => {
    const { id, status, required } = result;
    return "output" in result
      ? { id, status, required, exitCode: result.output.exitCode }
      : { id, status, required, error: result.error };
  });
}

export async function runChecks(
  session: HarnessSession,
  worktree: TaskWorktree,
  trigger: VerificationTrigger,
  source: VerificationSource,
  requestApproval?: RequestApproval,
): Promise<readonly VerificationResult[]> {
  if (!VERIFICATION_TRIGGERS.includes(trigger)) throw new ToolRequestError("INVALID_INPUT");
  const checks = sessionChecks(session).filter(check => check.trigger === trigger);
  if (!checks.length) return [];

  const history: VerificationHistory = histories.get(session) ?? { nextId: 1, entries: [] };
  histories.set(session, history);
  const id = history.nextId++;
  const startedAt = Date.now();
  let digest: string | undefined;

  function finish(results: VerificationResult[]) {
    const finishedAt = Date.now();
    for (const result of results) {
      if ("output" in result) Object.freeze(result.output);
      Object.freeze(result);
    }
    const run = Object.freeze({
      id, trigger, worktreePath: worktree.path, commit: worktree.commit,
      snapshotDigest: digest ?? null, startedAt, finishedAt,
      durationMs: Math.max(0, finishedAt - startedAt),
      results: Object.freeze(results),
    });
    history.entries.push({ worktree: new WeakRef(worktree), run });
    history.entries.sort((a, b) => a.run.id - b.run.id);
    if (history.entries.length > historyLimit) history.entries.shift();
    return run.results;
  }

  if (session.readOnly) {
    return finish(checks.map(check => ({ ...check, status: "not-run", error: "POLICY_DENIED" })));
  }

  let dispatched: SandboxRequest | undefined;
  function checkRevision() {
    if (source.revision !== undefined && worktreeChanges(worktree, session).commandRevision !== source.revision) {
      throw new ToolRequestError("FILE_CHANGED");
    }
  }
  function onDispatch(current: string, request: SandboxRequest) {
    checkRevision();
    source.digest ??= current;
    if (source.digest !== current) throw new ToolRequestError("FILE_CHANGED");
    digest = current;
    dispatched = request;
  }

  const commands = source.handlers ?? new Map([
    ["bash", createCommandTool(session, worktree, source.sandbox)],
    ["test", createCommandTool(session, worktree, source.sandbox, "test")],
  ]);
  const automatic = source.revision !== undefined && trigger !== "before-completion";
  const execute = createVerificationExecutor(session, commands, requestApproval, onDispatch, !automatic,
    new Set(checks.map(check => check.commandId)));
  const results: VerificationResult[] = [];

  for (const check of checks) {
    const blocked = source.blocked ?? session.task.stopReason();
    if (blocked) {
      results.push({ ...check, status: "not-run", error: blocked });
      continue;
    }
    const toolId = check.commandId === testCommand ? "test" : "bash";
    if (commands.get(toolId)?.binding?.worktree !== worktree) {
      results.push({ ...check, status: "not-run", error: "TOOL_UNAVAILABLE" });
      continue;
    }
    dispatched = undefined;
    const result = await execute(toolId, { command: check.commandId });
    if (!result.success) {
      const { error } = result;
      if (error === "SANDBOX_CLEANUP_FAILED" || error === "RECOVERY_REQUIRED" ||
          error === "TASK_TIMEOUT" || error === "TASK_CANCELLED" || error === "FILE_CHANGED") {
        source.blocked = error;
      }
      const interrupted = error === "COMMAND_TIMEOUT" || error === "SANDBOX_CLEANUP_FAILED" ||
        error === "EXECUTION_FAILED" || (dispatched && (error === "TASK_TIMEOUT" || error === "TASK_CANCELLED"));
      results.push({ ...check, status: interrupted ? "error" : "not-run", error });
    } else if (!dispatched || result.outputError || !isSandboxResult(result.data)) {
      results.push({ ...check, status: "error", error: result.outputError ?? "INVALID_OUTPUT" });
    } else {
      const checked: VerificationResult = { ...check, status: result.data.exitCode === 0 ? "passed" : "failed", output: result.data };
      dispatchedCommands.set(checked, dispatched);
      results.push(checked);
    }
  }
  if (!results.some(result => result.status === "passed")) return finish(results);
  let invalidated: ToolError | undefined;
  if (source.blocked === "FILE_CHANGED") {
    invalidated = source.blocked;
  } else {
    try {
      const current = await session.task.wait(signal => captureSnapshot(session, worktree, signal, false));
      await session.task.wait(() => verifyWorktreeHead(worktree));
      checkRevision();
      invalidated = current.digest !== digest ? "FILE_CHANGED" : session.task.stopReason();
    } catch (error) {
      invalidated = error instanceof ToolRequestError ? error.code : session.task.stopReason() ?? "EXECUTION_FAILED";
    }
  }
  if (!invalidated) return finish(results);
  source.blocked ??= invalidated;
  return finish(results.map(result => {
    if (result.status !== "passed") return result;
    const { id, commandId, trigger, required } = result;
    return { id, commandId, trigger, required, status: "error", error: invalidated };
  }));
}
