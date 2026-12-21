import { VERIFICATION_TRIGGERS, type VerificationCheck, type VerificationTrigger } from "@arcbase/core";
import { createToolExecutor, ToolRequestError, type RequestApproval, type ToolError } from "./execution.js";
import type { HarnessSession } from "./session.js";
import { createCommandTool, isSandboxResult, testCommand } from "./tools/command.js";
import type { CommandSandbox, SandboxResult } from "./tools/sandbox.js";
import { captureSnapshot } from "./tools/snapshot.js";
import type { TaskWorktree } from "./worktree.js";

export type VerificationResult = VerificationCheck & (
  | { readonly status: "passed" | "failed"; readonly output: SandboxResult }
  | { readonly status: "not-run" | "error"; readonly error: ToolError | "INVALID_OUTPUT" }
);

export async function runVerification(
  session: HarnessSession,
  worktree: TaskWorktree,
  trigger: VerificationTrigger,
  sandbox?: CommandSandbox,
  requestApproval?: RequestApproval,
): Promise<readonly VerificationResult[]> {
  if (!VERIFICATION_TRIGGERS.includes(trigger)) throw new ToolRequestError("INVALID_INPUT");
  const checks = session.harness.verification.checks
    .filter(check => check.trigger === trigger)
    .map(check => ({ ...check }));
  if (!checks.length) return [];
  if (session.readOnly) {
    return checks.map(check => ({ ...check, status: "not-run", error: "POLICY_DENIED" }));
  }

  let digest: string | undefined;
  let dispatched = false;
  function onDispatch(current: string) {
    digest ??= current;
    if (digest !== current) throw new ToolRequestError("FILE_CHANGED");
    dispatched = true;
  }

  const execute = createToolExecutor(session, new Map([
    ["bash", createCommandTool(session, worktree, sandbox, "bash", onDispatch)],
    ["test", createCommandTool(session, worktree, sandbox, "test", onDispatch)],
  ]), requestApproval);
  const results: VerificationResult[] = [];
  let blocked: ToolError | undefined;

  for (const check of checks) {
    blocked ??= session.task.stopReason();
    if (blocked) {
      results.push({ ...check, status: "not-run", error: blocked });
      continue;
    }
    const toolId = check.commandId === testCommand ? "test" : "bash";
    dispatched = false;
    const result = await execute(toolId, { command: check.commandId });
    if (!result.success) {
      const { error } = result;
      if (error === "SANDBOX_CLEANUP_FAILED" || error === "RECOVERY_REQUIRED" ||
          error === "TASK_TIMEOUT" || error === "TASK_CANCELLED" || error === "FILE_CHANGED") {
        blocked = error;
      }
      const interrupted = error === "COMMAND_TIMEOUT" || error === "SANDBOX_CLEANUP_FAILED" ||
        error === "EXECUTION_FAILED" || (dispatched && (error === "TASK_TIMEOUT" || error === "TASK_CANCELLED"));
      results.push({ ...check, status: interrupted ? "error" : "not-run", error });
    } else if (result.outputError || !isSandboxResult(result.data)) {
      results.push({ ...check, status: "error", error: result.outputError ?? "INVALID_OUTPUT" });
    } else {
      results.push({ ...check, status: result.data.exitCode === 0 ? "passed" : "failed", output: result.data });
    }
  }
  if (!results.some(result => result.status === "passed")) return results;
  let invalidated: ToolError | undefined;
  if (blocked === "FILE_CHANGED") {
    invalidated = blocked;
  } else if (!session.task.stopReason()) {
    try {
      const current = await session.task.wait(signal => captureSnapshot(session, worktree, signal, false));
      if (current.digest !== digest) invalidated = "FILE_CHANGED";
    } catch (error) {
      invalidated = error instanceof ToolRequestError ? error.code : session.task.stopReason() ?? "EXECUTION_FAILED";
    }
  }
  if (!invalidated) return results;
  return results.map((result, index) => result.status === "passed"
    ? { ...checks[index]!, status: "error", error: invalidated }
    : result);
}
