import { randomUUID } from "node:crypto";
import { ToolRequestError, type ToolError } from "../execution.js";
import type { HarnessSession } from "../session.js";
import type { CommandSandbox, SandboxProgress, SandboxRequest, SandboxResult } from "./sandbox.js";

type ProcessState = "preparing" | SandboxProgress["state"] | "completed" | "failed" |
  "timed-out" | "cancelled" | "cleanup-failed";

interface ProcessRecord {
  id: string;
  command: string;
  state: ProcessState;
  resourceName?: string;
  resourceId?: string;
  termination?: NonNullable<SandboxProgress["termination"]>;
  startedAt: number;
  finishedAt?: number;
  recoveredAt?: number;
  exitCode?: number;
  error?: ToolError;
}

export type ProcessSnapshot = Readonly<ProcessRecord & { durationMs: number; holdsSlot: boolean }>;

const records = new WeakMap<object, ProcessRecord[]>();
const sessionIds = new WeakMap<object, string>();
const pendingReports = new WeakMap<(progress: SandboxProgress) => void, { sessionId: string; record: ProcessRecord }>();
const cleanupChecks = new WeakMap<ProcessRecord, () => boolean>();
const historyLimit = 40;
const phases: readonly ProcessState[] = [
  "preparing", "creating", "verifying", "starting", "running", "terminating", "forcing", "cleaning",
];

export function claimProcessSlot(
  report: (progress: SandboxProgress) => void,
  checkCleanup: (processId: string, sessionId: string) => boolean,
) {
  const slot = pendingReports.get(report);
  pendingReports.delete(report);
  if (!slot) return;
  const { record, sessionId } = slot;
  cleanupChecks.set(record, () => checkCleanup(record.id, sessionId));
  return { sessionId, processId: record.id };
}

function holdsSlot(record: ProcessRecord) {
  if (record.finishedAt === undefined) return true;
  if (record.state !== "cleanup-failed" || record.recoveredAt !== undefined) return false;
  if (!cleanupChecks.get(record)?.()) return true;
  record.recoveredAt = Date.now();
  cleanupChecks.delete(record);
  return false;
}

export function listProcesses(owner: HarnessSession | CommandSandbox): readonly ProcessSnapshot[] {
  const now = Date.now();
  return Object.freeze((records.get(owner) ?? []).map(record => {
    const held = holdsSlot(record);
    return Object.freeze({
      ...record,
      durationMs: Math.max(0, (record.finishedAt ?? now) - record.startedAt),
      holdsSlot: held,
    });
  }));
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
    if (progress.resourceName) record.resourceName = progress.resourceName;
    if (progress.resourceId) record.resourceId = progress.resourceId;
  }

  const sessionId = sessionIds.get(owner) ?? randomUUID();
  sessionIds.set(owner, sessionId);
  pendingReports.set(report, { sessionId, record });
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
    if (record.state !== "cleanup-failed") cleanupChecks.delete(record);
    record.finishedAt = Date.now();
    processes.splice(processes.indexOf(record), 1);
    processes.push(record);
    if (processes.filter(item => !holdsSlot(item)).length > historyLimit) {
      processes.splice(processes.findIndex(item => !holdsSlot(item)), 1);
    }
  }
}
