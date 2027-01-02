import type { ContextIntegrityPolicy, ContextSource } from "@arcbase/core";
import type { ContextPart } from "./context.js";
import type { ToolResult, ToolWorkspace } from "./execution.js";
import type { HarnessSession } from "./session.js";
import { containsCredential } from "./sensitive-data.js";
import type { StopReason } from "./task.js";

export interface ContextReference {
  readonly sourceId: string;
  readonly origin: string;
  readonly text: string;
}

export type HistoryEntry =
  | { readonly sourceId: string; readonly role: "user" | "assistant"; readonly text: string; readonly messageId?: string }
  | {
      readonly sourceId: string;
      readonly role: "tool";
      readonly callId: string;
      readonly result: ToolResult;
      readonly arguments?: Readonly<Record<string, unknown>>;
    };

export interface DynamicContextInput {
  readonly task: string;
  readonly references?: readonly ContextReference[];
  readonly history?: readonly HistoryEntry[];
}

export type DynamicContextResult =
  | { readonly success: true; readonly parts: readonly ContextPart[] }
  | {
      readonly success: false;
      readonly error: StopReason | "INVALID_CONTEXT" | "UNKNOWN_SOURCE" | "INVALID_TASK_SOURCE" |
        "INVALID_TOOL_RESULT" | "CONTEXT_CONFLICT" | "SENSITIVE_CONTEXT" | "RETRIEVAL_FAILED" |
        "TOKEN_COUNT_FAILED" | "SOURCE_LIMIT" | "TASK_BUSY" | "INVALID_SYSTEM_SOURCE" |
        "INPUT_LIMIT" | "OUTPUT_LIMIT" | "CONTEXT_LIMIT" | "MEMORY_UNAVAILABLE";
      readonly sourceId?: string;
    };

type Task = HarnessSession["task"];
const results = new WeakMap<ToolResult, {
  task: Task; workspace: ToolWorkspace; toolId: string; snapshot: string; failed: boolean;
}>();
const batches = new WeakMap<ContextPart, {
  task: Task; workspace: ToolWorkspace | undefined; parts: readonly ContextPart[];
}>();
const historyParts = new WeakMap<ContextPart, {
  turn: number;
  messageId?: string;
  toolId?: string;
  callId?: string;
  argumentsKey?: string;
  snapshot?: string;
  failed?: boolean;
}>();

export function historyEntry(part: ContextPart) {
  return historyParts.get(part);
}

export function fitSearchResult(part: ContextPart, limit: number, countTokens: (text: string) => number) {
  const entry = historyParts.get(part);
  if (entry?.toolId !== "context_search" || entry.failed || limit <= 0) return;
  const message = JSON.parse(part.text);
  const matches = message.result.data;
  if (!Array.isArray(matches) || matches.length > 32) return;
  for (let i = matches.length - 1; i >= 0; i--) {
    const match = matches[i];
    if (match?.type !== "reference" || typeof match.text !== "string") continue;
    delete match.text;
    match.disclosure = "reference";
    const text = JSON.stringify(message);
    const tokens = countTokens(text);
    if (tokens <= limit) return { text, tokens };
  }
  while (matches.length > 1) {
    matches.pop();
    const text = JSON.stringify(message);
    const tokens = countTokens(text);
    if (tokens <= limit) return { text, tokens };
  }
}

export function isToolError(part: ContextPart) {
  return historyParts.get(part)?.failed === true;
}

export function injectedBatch(part: ContextPart) {
  return batches.get(part);
}

export function recordToolResult(task: Task, workspace: ToolWorkspace, toolId: string, result: ToolResult, failed = false) {
  results.set(result, {
    task, workspace, toolId, snapshot: JSON.stringify(result),
    failed: failed || !result.success || result.outputError !== undefined,
  });
  return result;
}

export function duplicateObservation(original: ToolResult, callId: string) {
  const receipt = results.get(original);
  if (!receipt || receipt.failed) throw new Error("Expected a successful observation.");
  return recordToolResult(receipt.task, receipt.workspace, receipt.toolId, { success: true, data: { duplicateOf: callId } });
}

function hasText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function taskTextError(text: string, filterSensitiveData: boolean) {
  if (!hasText(text)) return "INVALID_CONTEXT";
  if (filterSensitiveData && containsCredential(text)) return "SENSITIVE_CONTEXT";
}

export function injectContext(
  task: Task,
  sources: ReadonlyMap<string, ContextSource>,
  integrity: ContextIntegrityPolicy,
  input: DynamicContextInput,
  loadMemory?: () => readonly ContextPart[],
): DynamicContextResult {
  const stopped = task.stopReason();
  if (stopped) return { success: false, error: stopped };
  if (!input) return { success: false, error: "INVALID_CONTEXT" };
  const { task: taskText, references = [], history = [] } = input;
  const error = taskTextError(taskText, integrity.filterSensitiveData);
  if (error) return { success: false, error };
  if (!Array.isArray(references) || !Array.isArray(history)) return { success: false, error: "INVALID_CONTEXT" };
  const tasks = [...sources.values()].filter(source => source.layer === "task" && source.required);
  if (tasks.length !== 1) return { success: false, error: "INVALID_TASK_SOURCE" };

  const parts: ContextPart[] = [];
  let workspace: ToolWorkspace | undefined;
  function encode(value: object) {
    if (!integrity.filterSensitiveData) return JSON.stringify(value);
    let sensitive = false;
    const text = JSON.stringify(value, (key, field: unknown) => {
      sensitive ||= containsCredential(key) || (typeof field === "string" && containsCredential(field));
      return field;
    });
    return sensitive || containsCredential(text) ? undefined : text;
  }
  const origins = new Map<string, Set<string>>();
  const callIds = new Set<string>();
  const usedResults = new Set<ToolResult>();
  for (const reference of references) {
    if (!reference) return { success: false, error: "INVALID_CONTEXT" };
    const { sourceId, origin, text } = reference;
    if (!hasText(sourceId) || !hasText(origin) || !hasText(text)) return { success: false, error: "INVALID_CONTEXT" };
    const source = sources.get(sourceId);
    if (!source) return { success: false, error: "UNKNOWN_SOURCE", sourceId };
    if (source.layer !== "environment" && source.layer !== "domain") {
      return { success: false, error: "INVALID_CONTEXT", sourceId };
    }
    const key = JSON.stringify([sourceId, origin]);
    const previous = origins.get(key) ?? new Set<string>();
    if (integrity.deduplicateSources && previous.has(text)) continue;
    if (integrity.detectConflicts && previous.size && !previous.has(text)) {
      return { success: false, error: "CONTEXT_CONFLICT", sourceId };
    }
    previous.add(text);
    origins.set(key, previous);
    const encoded = encode({ type: "reference", origin, text });
    if (!encoded) return { success: false, error: "SENSITIVE_CONTEXT", sourceId };
    parts.push({ sourceId, text: encoded });
  }

  let turn = 0;
  const messageIds = new Set<string>();
  let previousRole: HistoryEntry["role"] | undefined;
  let assistantTurn = false;
  for (const entry of history) {
    if (!entry) return { success: false, error: "INVALID_CONTEXT" };
    const { sourceId, role } = entry;
    if (!hasText(sourceId)) return { success: false, error: "INVALID_CONTEXT" };
    const source = sources.get(sourceId);
    if (!source) return { success: false, error: "UNKNOWN_SOURCE", sourceId };
    if (source.layer !== "history") return { success: false, error: "INVALID_CONTEXT", sourceId };
    if (role === "user") {
      turn++;
      assistantTurn = false;
    } else if (role === "assistant") {
      if (previousRole !== "user") turn++;
      assistantTurn = true;
    } else if (!assistantTurn && previousRole !== "user") {
      turn++;
    }
    previousRole = role;
    if (role === "tool") {
      const { callId, result, arguments: args } = entry;
      const recorded = results.get(result);
      if (!hasText(callId) || callIds.has(callId) || usedResults.has(result) || recorded?.task !== task ||
          (workspace !== undefined && recorded.workspace !== workspace)) {
        return { success: false, error: "INVALID_TOOL_RESULT", sourceId };
      }
      workspace = recorded.workspace;
      callIds.add(callId);
      usedResults.add(result);
      if (args !== undefined && (!args || typeof args !== "object" || Array.isArray(args))) {
        return { success: false, error: "INVALID_CONTEXT", sourceId };
      }
      let text: string | undefined;
      let argumentsKey: string | undefined;
      try {
        argumentsKey = args === undefined ? undefined : JSON.stringify(args);
        text = encode({ role, callId, toolId: recorded.toolId, arguments: args, result: JSON.parse(recorded.snapshot) });
      } catch {
        return { success: false, error: "INVALID_CONTEXT", sourceId };
      }
      if (!text) return { success: false, error: "SENSITIVE_CONTEXT", sourceId };
      const part: ContextPart = { sourceId, text, kind: "tool-result" };
      historyParts.set(part, {
        turn, callId, toolId: recorded.toolId, snapshot: recorded.snapshot, failed: recorded.failed,
        ...(argumentsKey !== undefined && { argumentsKey }),
      });
      parts.push(part);
    } else if (role === "user" || role === "assistant") {
      const { text, messageId } = entry;
      if (!hasText(text)) return { success: false, error: "INVALID_CONTEXT", sourceId };
      if (messageId !== undefined) {
        if (!hasText(messageId) || messageIds.has(messageId)) {
          return { success: false, error: "INVALID_CONTEXT", sourceId };
        }
        if (taskTextError(messageId, integrity.filterSensitiveData)) {
          return { success: false, error: "SENSITIVE_CONTEXT", sourceId };
        }
        messageIds.add(messageId);
      }
      const encoded = encode({ role, text });
      if (!encoded) return { success: false, error: "SENSITIVE_CONTEXT", sourceId };
      const part = { sourceId, text: encoded };
      historyParts.set(part, messageId === undefined ? { turn } : { turn, messageId });
      parts.push(part);
    } else {
      return { success: false, error: "INVALID_CONTEXT", sourceId };
    }
  }

  if (loadMemory) {
    try {
      parts.push(...loadMemory());
    } catch {
      return { success: false, error: "MEMORY_UNAVAILABLE" };
    }
  }
  parts.push({ sourceId: tasks[0]!.id, text: taskText });
  const interrupted = task.stopReason();
  if (interrupted) return { success: false, error: interrupted };
  return issueContext(task, workspace, parts);
}

export function issueContext(task: Task, workspace: ToolWorkspace | undefined, parts: readonly ContextPart[]) {
  const batch = Object.freeze({ task, workspace, parts: Object.freeze(parts.map(part => Object.freeze(part))) });
  for (const part of batch.parts) batches.set(part, batch);
  return Object.freeze({ success: true, parts: batch.parts });
}
