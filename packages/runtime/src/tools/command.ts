import { isDeepStrictEqual } from "node:util";
import { ToolRequestError, type ToolHandler } from "../execution.js";
import { matchesSessionCommand, type HarnessSession } from "../session.js";
import { evaluatePolicy } from "../policy.js";
import { bindTool, defineTool } from "../tool-definitions.js";
import { inspectWorktree, verifyWorktreeHead, worktreeChanges, type TaskWorktree } from "../worktree.js";
import type { CommandSandbox, SandboxRequest, SandboxResult } from "./sandbox.js";
import { captureSnapshot } from "./snapshot.js";
import { trackProcess } from "./process.js";

function positiveLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function resultOverhead(exitCode: number, truncated: boolean) {
  return Buffer.byteLength(JSON.stringify({ exitCode, stdout: "", stderr: "", truncated }));
}

export function sandboxRequest(session: HarnessSession, command: string): SandboxRequest {
  const { controls, resources } = session.harness.guardrails;
  const execution = controls?.execution;
  const filesystem = controls?.filesystem;
  if (session.readOnly || !execution || typeof execution !== "object" ||
      !("isolation" in execution) || execution.isolation !== "required" ||
      !("network" in execution) || execution.network !== "deny" ||
      !("elevatedPrivileges" in execution) || execution.elevatedPrivileges !== false ||
      !("commandTimeoutMs" in execution) || !positiveLimit(execution.commandTimeoutMs) ||
      !("maxConcurrentProcesses" in execution) || !positiveLimit(execution.maxConcurrentProcesses) ||
      !("allowedCommands" in execution) || !Array.isArray(execution.allowedCommands) ||
      !filesystem || typeof filesystem !== "object" || !("scope" in filesystem) || filesystem.scope !== "workspace" ||
      !("deniedReadPaths" in filesystem) || !Array.isArray(filesystem.deniedReadPaths) ||
      !filesystem.deniedReadPaths.every(path => typeof path === "string") ||
      !positiveLimit(resources.maxToolOutputBytes)) {
    throw new ToolRequestError("POLICY_DENIED");
  }

  const terminationGraceMs = "terminationGraceMs" in execution ? execution.terminationGraceMs : 5000;
  if (!positiveLimit(terminationGraceMs) || terminationGraceMs > 60000) throw new ToolRequestError("POLICY_DENIED");
  if (resources.maxToolOutputBytes < resultOverhead(Number.MIN_SAFE_INTEGER, false)) {
    throw new ToolRequestError("OUTPUT_TOO_LARGE");
  }

  const matches = execution.allowedCommands.filter(entry => entry?.id === command);
  const selected = matches[0];
  if (matches.length !== 1 || !matchesSessionCommand(session, command, selected) || typeof selected.executable !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(selected.executable) ||
      !Array.isArray(selected.args) || selected.args.length > 64 ||
      !selected.args.every((arg: unknown) => typeof arg === "string" && /^[a-zA-Z0-9_:@=.+-]{1,1024}$/.test(arg))) {
    throw new ToolRequestError("POLICY_DENIED");
  }

  if (command === "git.diff" || command === "git.status") {
    if (selected.executable !== "git" || !isDeepStrictEqual(selected.args, [command.slice(4)])) {
      throw new ToolRequestError("POLICY_DENIED");
    }
  } else if (selected.executable.toLowerCase() === "git") {
    throw new ToolRequestError("POLICY_DENIED");
  }

  return Object.freeze({
    command,
    executable: selected.executable,
    args: Object.freeze([...selected.args]),
    workspaceAccess: "disposable-copy",
    deniedReadPaths: Object.freeze([...filesystem.deniedReadPaths]),
    isolation: execution.isolation,
    network: execution.network,
    elevatedPrivileges: execution.elevatedPrivileges,
    inheritEnvironment: false,
    shell: false,
    commandTimeoutMs: execution.commandTimeoutMs,
    terminationGraceMs,
    maxConcurrentProcesses: execution.maxConcurrentProcesses,
    maxOutputBytes: resources.maxToolOutputBytes,
  });
}

function requireSandbox(sandbox: CommandSandbox | undefined, request: SandboxRequest): asserts sandbox is CommandSandbox {
  try {
    if (sandbox?.supports(request) === true && typeof sandbox.execute === "function") return;
  } catch {
    throw new ToolRequestError("SANDBOX_UNAVAILABLE");
  }
  throw new ToolRequestError("SANDBOX_UNAVAILABLE");
}

function outputPrefix(text: string, budget: number) {
  if (text.length <= budget) {
    const bytes = Buffer.byteLength(JSON.stringify(text)) - 2;
    if (bytes <= budget) return { text, bytes };
  }
  let length = 0;
  let bytes = 0;
  for (const character of text) {
    const cost = Buffer.byteLength(JSON.stringify(character)) - 2;
    if (bytes + cost > budget) break;
    bytes += cost;
    length += character.length;
  }
  return { text: text.slice(0, length), bytes };
}

export function isSandboxResult(value: unknown): value is SandboxResult {
  return typeof value === "object" && value !== null &&
    "exitCode" in value && Number.isSafeInteger(value.exitCode) &&
    "stdout" in value && typeof value.stdout === "string" &&
    "stderr" in value && typeof value.stderr === "string" &&
    "truncated" in value && typeof value.truncated === "boolean";
}

function boundedResult(result: SandboxResult, maxBytes: number) {
  if (!isSandboxResult(result)) throw new Error("Invalid sandbox result.");
  const { exitCode, stdout, stderr, truncated } = result;
  const budget = maxBytes - resultOverhead(exitCode, truncated);
  let out = outputPrefix(stdout, budget);
  let err = outputPrefix(stderr, budget - out.bytes);
  if (out.text.length === stdout.length && err.text.length === stderr.length) {
    return { exitCode, stdout, stderr, truncated };
  }
  if (err.text.length < stderr.length) {
    err = outputPrefix(stderr, Math.ceil(budget / 2));
    out = outputPrefix(stdout, budget - err.bytes);
    err = outputPrefix(stderr, budget - out.bytes);
  }
  return { exitCode, stdout: out.text, stderr: err.text, truncated: true };
}

export const testCommand = "project.test";

export function createCommandTool(
  session: HarnessSession,
  worktree: TaskWorktree,
  sandbox?: CommandSandbox,
  toolId: "bash" | "test" = "bash",
  onDispatch?: (digest: string) => void,
): ToolHandler {
  if (toolId !== "bash" && toolId !== "test") throw new ToolRequestError("INVALID_INPUT");
  const changes = worktreeChanges(worktree, session);
  const prepare: ToolHandler = input => {
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== 1 ||
        !Object.hasOwn(input, "command") || !("command" in input) || typeof input.command !== "string" ||
        input.command.length > 128 || !/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/.test(input.command)) {
      throw new ToolRequestError("INVALID_INPUT");
    }

    const { command } = input;
    if (toolId === "test" && command !== testCommand) throw new ToolRequestError("POLICY_DENIED");
    const request = sandboxRequest(session, command);
    const revision = changes.commandRevision;
    const inspection = command === "git.diff" || command === "git.status" ? command : undefined;
    if (!inspection) requireSandbox(sandbox, request);
    const summary = inspection
      ? "Inspect " + inspection + " changed paths in the task snapshot"
      : "Run " + command + " in sandbox " + JSON.stringify([request.executable, ...request.args]);
    let approvedDigest: string | undefined;

    function recheck() {
      if (!isDeepStrictEqual(request, sandboxRequest(session, command))) throw new ToolRequestError("POLICY_DENIED");
      if (worktreeChanges(worktree, session).commandRevision !== revision) throw new ToolRequestError("FILE_CHANGED");
    }

    return {
      actions: [command],
      awaitCleanup: !!inspection || sandbox?.awaitCleanup === true,
      isFailure: output => isSandboxResult(output) && output.exitCode !== 0,
      summary,
      async prepareApproval(signal) {
        const { digest } = await captureSnapshot(session, worktree, signal, false);
        recheck();
        approvedDigest = digest;
        return summary + " on snapshot " + digest;
      },
      async run(signal, recheckAccess, recordDispatch) {
        recheck();
        return trackProcess(session, request, signal, async report => {
          const snapshot = await captureSnapshot(session, worktree, signal, true);
          if (approvedDigest && snapshot.digest !== approvedDigest) throw new ToolRequestError("FILE_CHANGED");
          if (recordDispatch || inspection) await verifyWorktreeHead(worktree);
          if (!inspection) requireSandbox(sandbox, request);
          recheck();
          recheckAccess?.();
          signal.throwIfAborted();
          onDispatch?.(snapshot.digest);
          recordDispatch?.(snapshot.digest, request);
          if (inspection) {
            const timeout = AbortSignal.timeout(request.commandTimeoutMs);
            const stop = AbortSignal.any([signal, timeout]);
            report({ state: "running" });
            try {
              const result = await inspectWorktree(session, worktree, snapshot, inspection, stop);
              stop.throwIfAborted();
              return boundedResult(result, request.maxOutputBytes);
            } catch (error) {
              if (timeout.aborted && !signal.aborted) throw new ToolRequestError("COMMAND_TIMEOUT");
              throw error;
            }
          }
          if (!sandbox) throw new ToolRequestError("SANDBOX_UNAVAILABLE");
          const result = await sandbox.execute(Object.freeze({ ...request, snapshot }), signal, report);
          return boundedResult(result, request.maxOutputBytes);
        });
      },
    };
  };
  return bindTool(prepare, { session, toolId, worktree }, canApprove => {
    const execution = session.harness.guardrails.controls?.execution;
    if (!execution || typeof execution !== "object" ||
        !("allowedCommands" in execution) || !Array.isArray(execution.allowedCommands)) return;
    try {
      changes.verifyRoot();
    } catch {
      return;
    }
    const commands: string[] = [];
    for (const entry of execution.allowedCommands) {
      const command = entry?.id;
      if (typeof command !== "string" || (toolId === "test" && command !== testCommand)) continue;
      const decision = evaluatePolicy(session, toolId, [command]);
      if (decision === "deny" || (decision === "require-approval" && !canApprove)) continue;
      try {
        prepare({ command });
        commands.push(command);
      } catch (error) {
        if (!(error instanceof ToolRequestError)) throw error;
      }
    }
    if (!commands.length) return;
    return defineTool(toolId, toolId === "test"
      ? "Run the project test suite in the sandbox."
      : "Run a sandboxed command or inspect Git changes by ID. git.diff lists changed paths against HEAD. git.status compares the initial index and current snapshot.", {
      command: { type: "string", enum: commands.sort() },
    });
  });
}
