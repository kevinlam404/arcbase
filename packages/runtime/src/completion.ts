import { isDeepStrictEqual } from "node:util";
import type { VerificationCheck } from "@arcbase/core";
import { ToolRequestError, type RequestApproval, type ToolError, type ToolHandler } from "./execution.js";
import { sessionChecks, type HarnessSession } from "./session.js";
import { taskActivity } from "./task.js";
import { createCommandTool, sandboxRequest } from "./tools/command.js";
import { listProcesses } from "./tools/process.js";
import type { CommandSandbox } from "./tools/sandbox.js";
import { captureSnapshot } from "./tools/snapshot.js";
import { latestVerificationRun, runChecks, verifiedCommand, type VerificationResult } from "./verification.js";
import { ownsCompletion, verifyWorktreeHead, worktreeChanges, type TaskWorktree } from "./worktree.js";

export type CompletionResult =
  | { readonly success: true; readonly snapshotDigest: string; readonly results: readonly VerificationResult[] }
  | {
      readonly success: false;
      readonly error: ToolError | "VERIFICATION_REQUIRED";
      readonly results: readonly VerificationResult[];
      readonly blockers: readonly string[];
    };

function previousResults(
  session: HarnessSession,
  worktree: TaskWorktree,
  checks: readonly VerificationCheck[],
  digest: string,
): VerificationResult[] {
  const latest = new Map<string, VerificationResult>();
  for (const trigger of ["after-edit", "after-change"] as const) {
    const run = latestVerificationRun(session, worktree, trigger);
    if (!run) continue;
    for (const result of run.results) {
      const { id, commandId, required } = result;
      latest.set(id, result.status === "passed" && run.snapshotDigest !== digest
        ? { id, commandId, required, trigger, status: "error", error: "FILE_CHANGED" }
        : result);
    }
  }
  const results: VerificationResult[] = [];
  for (const check of checks) {
    const result = latest.get(check.id);
    if (result?.commandId === check.commandId && result.trigger === check.trigger &&
        result.required === check.required) results.push(result);
  }
  return results;
}

export async function completeTask(
  session: HarnessSession,
  worktree: TaskWorktree,
  sandbox?: CommandSandbox,
  requestApproval?: RequestApproval,
): Promise<CompletionResult> {
  const { task } = session;
  const activity = taskActivity(task);
  const checks = sessionChecks(session);
  const results: VerificationResult[] = [];
  const blocked = (error: ToolError | "VERIFICATION_REQUIRED", blockers: string[] = []): CompletionResult =>
    ({ success: false, error, results, blockers });
  function checkResults(expected: readonly VerificationCheck[]) {
    const passed = new Map<string, VerificationResult>();
    for (const result of results) {
      if ("error" in result && (result.error === "SANDBOX_CLEANUP_FAILED" || result.error === "RECOVERY_REQUIRED")) {
        return blocked(result.error, [result.id]);
      }
      if (result.required && result.status === "passed") passed.set(result.id, result);
    }
    const blockers: string[] = [];
    for (const check of expected) {
      if (!check.required) continue;
      const result = passed.get(check.id);
      if (result?.commandId === check.commandId && result.trigger === check.trigger) {
        try {
          if (isDeepStrictEqual(verifiedCommand(result), sandboxRequest(session, check.commandId))) continue;
        } catch (error) {
          if (!(error instanceof ToolRequestError) || error.code !== "POLICY_DENIED") throw error;
        }
      }
      blockers.push(check.id);
    }
    if (blockers.length) return blocked("VERIFICATION_REQUIRED", blockers);
  }
  const stopped = task.stopReason();
  if (stopped) return blocked(stopped);
  if (activity.active || activity.pending || activity.completion || activity.modelTurn) return blocked("TASK_BUSY");
  if (session.readOnly || !isDeepStrictEqual(checks, session.harness.verification?.checks)) {
    return blocked("POLICY_DENIED");
  }
  if (listProcesses(session).some(process => process.holdsSlot)) return blocked("SANDBOX_CLEANUP_FAILED");

  const commands = new Map<string, ToolHandler>();
  activity.completion = commands;
  try {
    if (!ownsCompletion(session, worktree)) return blocked("WORKTREE_CONFLICT");
    const revision = worktreeChanges(worktree, session).commandRevision;
    await task.wait(() => verifyWorktreeHead(worktree));
    const snapshot = () => task.wait(signal => captureSnapshot(session, worktree, signal, false));
    const { digest } = await snapshot();
    const prior = checks.filter(check => check.trigger !== "before-completion");
    results.push(...previousResults(session, worktree, prior, digest));
    const priorFailure = checkResults(prior);
    if (priorFailure) return priorFailure;

    commands.set("bash", createCommandTool(session, worktree, sandbox));
    commands.set("test", createCommandTool(session, worktree, sandbox, "test"));
    const source = { handlers: commands, revision, digest };
    results.push(...await runChecks(session, worktree, "before-completion", source, requestApproval));
    const interrupted = task.stopReason();
    if (interrupted) return blocked(interrupted);
    if (listProcesses(session).some(process => process.holdsSlot)) return blocked("SANDBOX_CLEANUP_FAILED");
    if (results.every(result => !result.required || result.status === "passed")) {
      const current = await snapshot();
      if (current.digest !== digest) return blocked("FILE_CHANGED");
    }
    await task.wait(() => verifyWorktreeHead(worktree));
    if (worktreeChanges(worktree, session).commandRevision !== revision) return blocked("FILE_CHANGED");
    if (!ownsCompletion(session, worktree)) return blocked("WORKTREE_CONFLICT");
    if (session.task !== task || !isDeepStrictEqual(checks, session.harness.verification?.checks)) {
      return blocked("POLICY_DENIED");
    }
    const failure = checkResults(checks);
    if (failure) return failure;
    if (activity.pending || activity.active) return blocked("TASK_BUSY");
    const reason = task.stopReason();
    if (reason) return blocked(reason);
    activity.finish();
    return { success: true, snapshotDigest: digest, results: Object.freeze(results) };
  } catch (error) {
    return blocked(task.stopReason() ?? (error instanceof ToolRequestError ? error.code : "EXECUTION_FAILED"));
  } finally {
    delete activity.completion;
  }
}
