import { randomUUID } from "node:crypto";
import { ToolRequestError, type ToolError } from "../execution.js";
import type { HarnessSession } from "../session.js";
import type { SandboxProgress, SandboxRequest, SandboxResult } from "./sandbox.js";

type ProcessState = "preparing" | SandboxProgress["state"] | "completed" | "failed" |
  "timed-out" | "cancelled" | "cleanup-failed";

interface ProcessRecord {
  id: string;
  command: string;
  state: ProcessState;
  containerName?: string;
  containerId?: string;
  termination?: NonNullable<SandboxProgress["termination"]>;
  startedAt: number;
  finishedAt?: number;
  exitCode?: number;
  error?: ToolError;
}

export type ProcessSnapshot = Readonly<ProcessRecord & { durationMs: number; holdsSlot: boolean }>;

const records = new WeakMap<object, ProcessRecord[]>();
const pendingReports = new WeakSet<(progress: SandboxProgress) => void>();
const historyLimit = 40;
const phases: readonly ProcessState[] = [
  "preparing", "creating", "verifying", "starting", "running", "terminating", "forcing", "cleaning",
];

export function claimProcessSlot(report: (progress: SandboxProgress) => void) {
  return pendingReports.delete(report);
}

function holdsSlot(record: ProcessRecord) {
  return record.finishedAt === undefined || record.state === "cleanup-failed";
}

export function listProcesses(session: HarnessSession): readonly ProcessSnapshot[] {
  const now = Date.now();
  return Object.freeze((records.get(session) ?? []).map(record => Object.freeze({
    ...record,
    durationMs: Math.max(0, (record.finishedAt ?? now) - record.startedAt),
    holdsSlot: holdsSlot(record),
  })));
}

export async function trackProcess<T extends SandboxResult>(
  owner: object,
  request: SandboxRequest,
  signal: AbortSignal,
  run: (report: (progress: SandboxProgress) => void) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const processes = records.get(owner) ?? [];
  const limit = request.maxConcurrentProcesses;
  if (!Number.isSafeInteger(limit) || limit < 1 || processes.filter(holdsSlot).length >= limit) {
    throw new ToolRequestError("PROCESS_LIMIT");
  }

  const record: ProcessRecord = {
    id: randomUUID(), command: request.command, state: "preparing", startedAt: Date.now(),
  };
  processes.push(record);
  records.set(owner, processes);

  function report(progress: SandboxProgress) {
    if (record.finishedAt !== undefined || phases.indexOf(progress.state) <= phases.indexOf(record.state)) return;
    record.state = progress.state;
    if (progress.termination) record.termination = progress.termination;
    if (progress.containerName) record.containerName = progress.containerName;
    if (progress.containerId) record.containerId = progress.containerId;
  }

  pendingReports.add(report);
  try {
    const result = await run(report);
    signal.throwIfAborted();
    record.exitCode = result.exitCode;
    record.state = result.exitCode === 0 ? "completed" : "failed";
    return result;
  } catch (error) {
    const code = error instanceof ToolRequestError ? error.code : "EXECUTION_FAILED";
    if (code === "SANDBOX_CLEANUP_FAILED") {
      record.state = "cleanup-failed";
      record.error = code;
    } else if (code === "COMMAND_TIMEOUT") {
      record.state = "timed-out";
      record.error = code;
    } else if (signal.aborted) {
      record.state = signal.reason === "TASK_TIMEOUT" ? "timed-out" : "cancelled";
      record.error = signal.reason === "TASK_TIMEOUT" ? "TASK_TIMEOUT" : "TASK_CANCELLED";
    } else {
      record.state = "failed";
      record.error = code;
    }
    throw error;
  } finally {
    pendingReports.delete(report);
    record.finishedAt = Date.now();
    processes.splice(processes.indexOf(record), 1);
    processes.push(record);
    if (processes.filter(item => !holdsSlot(item)).length > historyLimit) {
      processes.splice(processes.findIndex(item => !holdsSlot(item)), 1);
    }
  }
}
