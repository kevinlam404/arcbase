import { createRequire } from "node:module";
import type { ContextSource, LoadedHarness } from "@arcbase/core";
import { prepareCompaction, type HistorySummarizer, type HistorySummary, type SummaryExcerpt } from "./compaction.js";
import { createHistoryPruner, historyOrder, type PruningReason } from "./history.js";
import { fitSearchResult, historyEntry, injectContext, injectedBatch, isToolError, taskTextError, type DynamicContextInput } from "./injection.js";
import { createPromptCachePrefix, type PromptCachePrefix } from "./prompt-cache.js";
import type { SystemInstructionResult } from "./prompt.js";
import { createRetrieval, isRequestedPart, type ContextDocument } from "./retrieval.js";
import type { createSessionMemory } from "./session-memory.js";
import { toolPartReceipt } from "./tool-definitions.js";
import { taskActivity, type createTask, type StopReason } from "./task.js";

export interface ContextPart {
  readonly sourceId: string;
  readonly text: string;
  readonly kind?: "text" | "tool-result";
}

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
}

export type TokenCounter = (text: string) => number;
export type TokenEncoding = "o200k_base" | "cl100k_base";

const require = createRequire(import.meta.url);
const ordinaryText = { disallowedSpecial: new Set<string>() };

function encodingCounter(encoding: TokenEncoding): TokenCounter {
  type CountTokens = typeof import("gpt-tokenizer/encoding/o200k_base").countTokens;
  let count: CountTokens | undefined;
  return text => {
    if (!count) {
      const tokenizer: { countTokens: CountTokens } = require(`gpt-tokenizer/encoding/${encoding}`);
      count = tokenizer.countTokens;
    }
    return count(text, ordinaryText);
  };
}

type Limit = "SOURCE_LIMIT" | "TOOL_OUTPUT_LIMIT" | "CONTEXT_LIMIT" | "INPUT_LIMIT";
type BudgetError = Limit | StopReason | "TASK_BUSY" | "OUTPUT_LIMIT" | "UNKNOWN_SOURCE" |
  "MISSING_SOURCE" | "INVALID_CONTEXT" | "INVALID_SYSTEM_SOURCE" | "INVALID_TOOL_SOURCE" |
  "SENSITIVE_CONTEXT" | "TOKEN_COUNT_FAILED" | "INVALID_TOOL_RESULT" | "INVALID_SUMMARY" |
  "COMPACTION_DISABLED" | "COMPACTION_FAILED";

interface CountedPart extends ContextPart {
  readonly tokens: number;
}

type BudgetFailure = { readonly success: false; readonly error: BudgetError; readonly sourceId?: string };

interface ContextPlan {
  readonly success: true;
  readonly parts: readonly CountedPart[];
  readonly promptCache?: PromptCachePrefix;
  readonly omitted: readonly { readonly sourceId: string; readonly index: number; readonly reason: Limit | PruningReason | "COMPACTED" }[];
  readonly prunedTokens: number;
  readonly summaries: readonly HistorySummary[];
  readonly compactedTokens: number;
  readonly inputTokensBeforeCompaction: number;
  readonly inputTokens: number;
  readonly maxOutputTokens: number;
  readonly remainingContextTokens: number;
  readonly needsCompaction: boolean;
  readonly framingTokens: number;
}

export type ContextReservation = BudgetFailure | (ContextPlan & {
  settle(usage: TokenUsage): void;
  chargeUnconfirmed(inputTokens: number): void;
  release(): void;
});

export interface CompactionOptions {
  readonly summarize?: HistorySummarizer;
  readonly framingTokens?: number;
}

interface ContextDraft {
  readonly success: true;
  readonly finish: (ids?: readonly number[]) => ContextPlan | BudgetFailure;
  readonly excerpts: readonly SummaryExcerpt[] | undefined;
}

function validCount(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

interface TokenLedger {
  usedInput: number;
  usedOutput: number;
  unconfirmedInput: number;
  unconfirmedOutput: number;
  cachedInput: number;
  cacheReportedInput: number;
  pending?: TokenUsage;
}

const tokenLedgers = new WeakMap<object, TokenLedger>();

export function createContextBudget(
  harness: LoadedHarness,
  task: ReturnType<typeof createTask>,
  assembleSystemInstructions: () => SystemInstructionResult,
  customCounter?: TokenCounter,
  encoding: TokenEncoding = "o200k_base",
  catalog: readonly ContextDocument[] = [],
  enablePromptCaching = false,
  memory?: ReturnType<typeof createSessionMemory>,
) {
  const counter = customCounter ?? encodingCounter(encoding);
  function countTokens(text: string) {
    const count = counter(text);
    if (!validCount(count) || (text.length > 0 && count === 0)) {
      throw new RangeError("Invalid token count.");
    }
    return count;
  }
  const { maxInputTokens, maxOutputTokens, maxContextTokens } = harness.guardrails.resources;
  const { reservedOutputTokens, compaction, toolOutput } = harness.context;
  const toolLimit = toolOutput.maxTokens;
  const preserveErrors = toolOutput.preserveErrors;
  const threshold = compaction.enabled ? compaction.threshold : Infinity;
  const canCompact = compaction.enabled && compaction.strategies.includes("summarize-history");
  let compactionRequested = false;
  const sources = new Map(harness.context.sources.map(source => [source.id, { ...source }]));
  const preservedSources = new Set(compaction.enabled ? compaction.preserveSources : []);
  const planHistory = createHistoryPruner(compaction, preserveErrors, sources, preservedSources);
  const describeCachePrefix = enablePromptCaching ? createPromptCachePrefix() : undefined;
  const integrity = { ...harness.context.integrity };
  const toolSources = [...sources.values()].filter(source => source.layer === "tools" && source.required);
  const toolSource = toolSources.length === 1 ? Object.freeze(toolSources[0]!) : undefined;
  const priority = [...sources.values()].sort((a, b) =>
    Number(b.required) - Number(a.required) || b.priority - a.priority);
  const activity = taskActivity(task);
  const ledger: TokenLedger = tokenLedgers.get(activity.budgetOwner) ?? {
    usedInput: 0, usedOutput: 0, unconfirmedInput: 0, unconfirmedOutput: 0, cachedInput: 0, cacheReportedInput: 0,
  };
  tokenLedgers.set(activity.budgetOwner, ledger);

  function inputCapacity() {
    if (ledger.pending) return { success: false, error: "TASK_BUSY" } as const;
    const output = Math.min(reservedOutputTokens, maxOutputTokens - ledger.usedOutput - ledger.unconfirmedOutput);
    if (output <= 0) return { success: false, error: "OUTPUT_LIMIT" } as const;
    const remainingInput = maxInputTokens - ledger.usedInput - ledger.unconfirmedInput;
    if (remainingInput <= 0) return { success: false, error: "INPUT_LIMIT" } as const;
    const window = maxContextTokens - output;
    const available = Math.min(window, remainingInput);
    const exhausted = available < window ? "INPUT_LIMIT" : "CONTEXT_LIMIT";
    return { success: true, output, window, available, exhausted } as const;
  }

  function retrievalCapacity(parts: readonly ContextPart[]) {
    const capacity = inputCapacity();
    if (!capacity.success) return capacity;
    const system = assembleSystemInstructions();
    if (!system.success) return system;
    let available = capacity.available - system.tokens;
    for (const part of parts) {
      if (!sources.get(part.sourceId)?.required && !(preserveErrors && isToolError(part))) continue;
      try {
        available -= countTokens(part.text);
      } catch {
        return { success: false, error: "TOKEN_COUNT_FAILED" } as const;
      }
    }
    if (available < 0) return { success: false, error: capacity.exhausted } as const;
    return { success: true, available } as const;
  }

  function selectContext(
    parts: readonly ContextPart[], framingTokens: number, force: boolean, custom: boolean, requiredToolCallIds: readonly string[],
  ): ContextDraft | BudgetFailure {
    if (!Array.isArray(parts) || !validCount(framingTokens) || !Array.isArray(requiredToolCallIds) ||
        requiredToolCallIds.some(id => typeof id !== "string" || !id.trim())) return { success: false, error: "INVALID_CONTEXT" };
    parts = [...parts];
    const capacity = inputCapacity();
    if (!capacity.success) return capacity;
    const { output, window, available, exhausted } = capacity;
    if (framingTokens > available) return { success: false, error: exhausted };

    const measured: CountedPart[] = [];
    const memoryReferences = new Map<number, { text: string; tokens: number }>();
    const historyTokens = new Map<ContextSource, number>();
    let total = framingTokens;
    let historyPressure = false;
    let systemPart: ContextPart | undefined;
    let toolReceipt: ReturnType<typeof toolPartReceipt>;
    let batch: readonly ContextPart[] | undefined;
    let position = 0;
    for (let index = 0; index < parts.length; index++) {
      const part = parts[index];
      if (!part) return { success: false, error: "INVALID_CONTEXT" };
      const { sourceId, text, kind = "text" } = part;
      const source = sources.get(sourceId);
      if (!source) return { success: false, error: "UNKNOWN_SOURCE", sourceId };
      if (source.layer === "system") {
        if (index !== 0 || kind !== "text" || !source.required) {
          return { success: false, error: "INVALID_SYSTEM_SOURCE", sourceId };
        }
        systemPart = part;
        continue;
      }
      let tokens: number;
      if (source.layer === "tools") {
        const receipt = toolPartReceipt(part);
        if (toolReceipt || batch || !receipt || source !== toolSource || kind !== "text") {
          return { success: false, error: "INVALID_TOOL_SOURCE", sourceId };
        }
        toolReceipt = receipt;
        tokens = receipt.tokens;
      } else {
        if (!batch) {
          const issued = injectedBatch(part);
          if (issued?.task === task) {
            if (issued.workspace !== undefined && issued.workspace !== toolReceipt?.workspace) {
              return { success: false, error: "INVALID_TOOL_RESULT", sourceId };
            }
            batch = issued.parts;
          } else if (!issued && source.layer === "task" && source.required && kind === "text" && index === parts.length - 1) {
            const error = taskTextError(text, integrity.filterSensitiveData);
            if (error) return { success: false, error, sourceId };
            batch = [part];
          }
        }
        if (batch?.[position] !== part) return { success: false, error: "INVALID_CONTEXT", sourceId };
        position++;
        try {
          tokens = countTokens(text);
          const reference = source.layer === "memory" ? memory?.referenceFor(part) : undefined;
          if (reference !== undefined) {
            const referenceTokens = reference === text ? tokens : countTokens(reference);
            memoryReferences.set(index, referenceTokens < tokens ? { text: reference, tokens: referenceTokens } : { text, tokens });
          }
        } catch {
          return { success: false, error: "TOKEN_COUNT_FAILED", sourceId };
        }
      }
      measured[index] = Object.freeze({ sourceId, text, kind, tokens });
      total += tokens;
      if (source.layer === "history") {
        const used = (historyTokens.get(source) ?? 0) + tokens;
        historyTokens.set(source, used);
        if (used / source.maxTokens >= threshold) historyPressure = true;
      }
    }

    if (batch && position !== batch.length) return { success: false, error: "INVALID_CONTEXT" };
    if (toolReceipt && !toolReceipt.isCurrent(task)) return { success: false, error: "INVALID_TOOL_SOURCE" };
    const system = assembleSystemInstructions();
    if (!system.success) return system;
    if (!systemPart) return { success: false, error: "MISSING_SOURCE", sourceId: system.data.sourceId };
    if (systemPart !== system.data) return { success: false, error: "INVALID_SYSTEM_SOURCE" };
    measured[0] = Object.freeze({ ...system.data, tokens: system.tokens });
    total += system.tokens;
    const pressure = historyPressure || total / window >= threshold || total > available;
    const { protectedIndices, candidates, outputGroups } = planHistory(historyTokens.size ? parts : [], pressure || force);
    const required = new Map<ContextSource, number[]>();
    const pendingResults = new Map<ContextSource, number[]>();
    const outstanding = new Set(requiredToolCallIds);
    const notices = new Map<number, { text: string; tokens: number }>();
    const pendingBySource = new Map<ContextSource, number>();
    let pendingTokens = 0;
    const requested = new Map<ContextSource, number[]>();
    const preserved = new Map<ContextSource, number[]>();
    const recent = new Map<ContextSource, number[]>();
    const optional = new Map<ContextSource, number[]>();
    const older = new Map<ContextSource, number[]>();
    for (let index = 0; index < measured.length; index++) {
      const part = parts[index]!;
      const source = sources.get(measured[index]!.sourceId)!;
      let group = optional;
      const entry = part.kind === "tool-result" ? historyEntry(parts[index]!) : undefined;
      const pendingResult = entry?.callId !== undefined && outstanding.delete(entry.callId);
      if (pendingResult) {
        const text = JSON.stringify({ role: "tool", callId: entry?.callId, toolId: entry?.toolId, outputOmitted: true });
        try {
          const tokens = countTokens(text);
          const minimum = Math.min(tokens, measured[index]!.tokens);
          notices.set(index, { text, tokens });
          pendingTokens += minimum;
          pendingBySource.set(source, (pendingBySource.get(source) ?? 0) + minimum);
        } catch {
          return { success: false, error: "TOKEN_COUNT_FAILED", sourceId: source.id };
        }
      }
      if (source.required) group = required;
      else if (pendingResult) group = pendingResults;
      else if (preserveErrors && isToolError(part)) group = required;
      else if (isRequestedPart(part)) group = requested;
      else if (preservedSources.has(source.id)) group = preserved;
      else if (protectedIndices.has(index)) group = recent;
      else if (candidates.has(index)) group = older;
      const indices = group.get(source) ?? [];
      indices.push(index);
      group.set(source, indices);
    }
    if (outstanding.size) return { success: false, error: "INVALID_TOOL_RESULT" };

    let input = framingTokens;
    let prunedTokens = 0;
    let recentHistoryOmitted = false;
    const skipped = new Map<number, Limit | PruningReason | "COMPACTED">();
    const budgets = new Map<ContextSource, number>();
    for (const groups of [required, pendingResults, requested, preserved, recent, optional, older]) {
      for (const source of priority) {
        const indices = groups.get(source);
        if (!indices) {
          if (groups === required && source.required) return { success: false, error: "MISSING_SOURCE", sourceId: source.id };
          continue;
        }
        if (groups === recent || (groups === preserved && source.layer === "history")) {
          indices.sort((a, b) => historyEntry(parts[b]!)!.turn - historyEntry(parts[a]!)!.turn);
        }
        if (groups === older) indices.sort((a, b) => historyOrder(candidates, a, b));
        let remaining = budgets.get(source) ?? source.maxTokens;
        let laterMemoryTokens = source.layer === "memory"
          ? indices.reduce((total, index) => total + (memoryReferences.get(index)?.tokens ?? 0), 0)
          : 0;
        for (const index of indices) {
          const part = measured[index]!;
          const { kind } = part;
          let tokens = part.tokens;
          const limit = Math.min(toolLimit, remaining, available - input);
          const notice = notices.get(index);
          if (notice) {
            const minimum = Math.min(notice.tokens, tokens);
            pendingTokens -= minimum;
            const laterInSource = pendingBySource.get(source)! - minimum;
            pendingBySource.set(source, laterInSource);
            const detailLimit = Math.min(toolLimit, remaining - laterInSource, available - input - pendingTokens);
            if (tokens > detailLimit && notice.tokens < tokens && notice.tokens <= limit) {
              measured[index] = Object.freeze({ ...part, ...notice });
              tokens = notice.tokens;
            }
          } else if (kind === "tool-result" && tokens > limit) {
            try {
              const fitted = fitSearchResult(parts[index]!, limit, countTokens);
              if (fitted) {
                measured[index] = Object.freeze({ ...part, ...fitted });
                tokens = fitted.tokens;
              }
            } catch {
              return { success: false, error: "TOKEN_COUNT_FAILED", sourceId: source.id };
            }
          }
          const reference = memoryReferences.get(index);
          if (reference) {
            laterMemoryTokens -= reference.tokens;
            const memoryBudget = Math.min(remaining, available - input);
            const detailBudget = Math.max(reference.tokens, memoryBudget - laterMemoryTokens);
            if (tokens > detailBudget && reference.tokens <= memoryBudget) {
              measured[index] = Object.freeze({ ...part, ...reference });
              tokens = reference.tokens;
            }
          }
          const pruning = candidates.get(index);
          const outputGroup = outputGroups.get(index);
          const canPrune = pruning !== "DUPLICATE_TOOL_RESULT" || outputGroup?.retained;
          if (!notice && pruning && canPrune && tokens <= toolLimit) {
            const windowPressure = (input + tokens) / window >= threshold || tokens > available - input;
            const sourcePressure = (source.maxTokens - remaining + tokens) / source.maxTokens >= threshold;
            if ((pruning === "DUPLICATE_TOOL_RESULT" && outputGroup?.exactQuery) || windowPressure || sourcePressure) {
              skipped.set(index, pruning);
              prunedTokens += part.tokens;
              continue;
            }
          }
          let reason: Limit | undefined;
          if (kind === "tool-result" && tokens > toolLimit) reason = "TOOL_OUTPUT_LIMIT";
          else if (tokens > remaining) reason = "SOURCE_LIMIT";
          else if (tokens > available - input) reason = exhausted;
          if (reason) {
            const protectedTurn = protectedIndices.has(index);
            if (groups === required || notice || (protectedTurn && kind !== "tool-result")) {
              return { success: false, error: reason, sourceId: source.id };
            }
            if (protectedTurn) recentHistoryOmitted = true;
            skipped.set(index, reason);
          } else {
            if (outputGroup && measured[index] === part) outputGroup.retained = true;
            remaining -= tokens;
            input += tokens;
          }
        }
        budgets.set(source, remaining);
      }
    }
    const draft = canCompact && (force || pressure) ? prepareCompaction({
      parts, measured, sources, preserved: preservedSources, recent: protectedIndices,
      omitted: skipped, remaining: budgets, threshold, windowPressure: input / window >= threshold,
      force, customSelection: custom,
    }) : undefined;
    if (draft?.error) return { success: false, error: draft.error };
    const finishCompaction = draft?.finish;

    function finish(ids?: readonly number[]): ContextPlan | BudgetFailure {
      if (ids !== undefined) {
        if (toolReceipt && !toolReceipt.isCurrent(task)) return { success: false, error: "INVALID_TOOL_SOURCE" };
        const current = assembleSystemInstructions();
        if (!current.success) return current;
        if (current.data !== systemPart) return { success: false, error: "INVALID_SYSTEM_SOURCE" };
      }
      let result;
      try {
        result = finishCompaction?.(ids, countTokens, available - input);
      } catch {
        return { success: false, error: "TOKEN_COUNT_FAILED" };
      }
      if (draft && !result) return { success: false, error: "INVALID_SUMMARY" };
      const summaries = result?.summaries ?? Object.freeze([]);
      for (const summary of summaries) {
        const first = summary.indices[0]!;
        measured[first] = Object.freeze({ ...result!.replacements.get(first)!, kind: "text" });
        skipped.delete(first);
        for (const index of summary.indices.slice(1)) skipped.set(index, "COMPACTED");
      }
      const inputTokens = result ? available - result.available : input;
      const promptCache = describeCachePrefix?.(measured.slice(0, toolReceipt ? 2 : 1));
      return Object.freeze({
        success: true, framingTokens, prunedTokens, summaries, inputTokens,
        ...(promptCache && { promptCache }),
        inputTokensBeforeCompaction: input,
        compactedTokens: summaries.reduce((sum, summary) => sum + summary.savedTokens, 0),
        parts: Object.freeze(measured.filter((_, index) => !skipped.has(index))),
        omitted: Object.freeze([...skipped].sort(([a], [b]) => a - b).map(([index, reason]) =>
          Object.freeze({ sourceId: measured[index]!.sourceId, index, reason }))),
        maxOutputTokens: output,
        remainingContextTokens: window - inputTokens,
        needsCompaction: recentHistoryOmitted || inputTokens / window >= threshold || !!result?.unresolved,
      });
    }
    return { success: true as const, finish, excerpts: draft?.excerpts };
  }

  function begin(
    parts: readonly ContextPart[], framingTokens: number, force: boolean, custom = false, requiredToolCallIds: readonly string[] = [],
  ): BudgetFailure | ContextDraft {
    const stopped = task.stopReason();
    if (stopped) return { success: false, error: stopped };
    if (activity.active || activity.pending || activity.completion) return { success: false, error: "TASK_BUSY" };
    activity.active++;
    try {
      const plan = selectContext(parts, framingTokens, force, custom, requiredToolCallIds);
      if (!plan.success) activity.active--;
      return plan;
    } catch (error) {
      activity.active--;
      throw error;
    }
  }

  function commit(plan: ContextPlan | BudgetFailure): ContextReservation {
    const interrupted = task.stopReason();
    if (interrupted) return { success: false, error: interrupted };
    if (!plan.success) return plan;
    const reservation = { inputTokens: plan.inputTokens, outputTokens: plan.maxOutputTokens };
    ledger.pending = reservation;
    function release() {
      if (ledger.pending !== reservation) throw new Error("Context reservation already closed.");
      delete ledger.pending;
      activity.active--;
    }
    return Object.freeze({
      ...plan,
      release,
      chargeUnconfirmed(inputTokens: number) {
        if (!validCount(inputTokens) || inputTokens > plan.inputTokens + plan.remainingContextTokens ||
            inputTokens > maxInputTokens - ledger.usedInput - ledger.unconfirmedInput) {
          throw new RangeError("Unconfirmed input must fit within the reservation's input allowance.");
        }
        release();
        ledger.unconfirmedInput += inputTokens;
        ledger.unconfirmedOutput += reservation.outputTokens;
      },
      settle({ inputTokens, outputTokens, cachedInputTokens }: TokenUsage) {
        if (!validCount(inputTokens) || !validCount(outputTokens) ||
            !validCount(ledger.usedInput + ledger.unconfirmedInput + inputTokens) ||
            !validCount(ledger.usedOutput + ledger.unconfirmedOutput + outputTokens)) {
          throw new RangeError("Expected nonnegative safe integer token usage.");
        }
        if (cachedInputTokens !== undefined && (!validCount(cachedInputTokens) || cachedInputTokens > inputTokens)) {
          throw new RangeError("Cached input tokens must be a nonnegative integer within total input tokens.");
        }
        release();
        compactionRequested = false;
        ledger.usedInput += inputTokens;
        ledger.usedOutput += outputTokens;
        if (cachedInputTokens !== undefined) {
          ledger.cachedInput += cachedInputTokens;
          ledger.cacheReportedInput += inputTokens;
        }
        memory?.record(plan.summaries);
      },
    });
  }

  function reserve(parts: readonly ContextPart[], framingTokens = 0, requiredToolCallIds: readonly string[] = []): ContextReservation {
    const draft = begin(parts, framingTokens, compactionRequested, false, requiredToolCallIds);
    if (!draft.success) return draft;
    try {
      return commit(draft.finish());
    } finally {
      if (!ledger.pending) activity.active--;
    }
  }

  async function compact(parts: readonly ContextPart[], options: CompactionOptions = {}): Promise<ContextReservation> {
    if (!canCompact) return { success: false, error: "COMPACTION_DISABLED" };
    const { summarize, framingTokens = 0 } = options;
    const draft = begin(parts, framingTokens, true, !!summarize);
    if (!draft.success) return draft;
    try {
      if (!summarize || !draft.excerpts?.length) return commit(draft.finish());
      const excerpts = draft.excerpts;
      const ids = await task.wait(async signal => summarize(excerpts, signal));
      if (!Array.isArray(ids)) return { success: false, error: "INVALID_SUMMARY" };
      return commit(draft.finish(ids));
    } catch {
      return { success: false, error: task.stopReason() ?? "COMPACTION_FAILED" };
    } finally {
      if (!ledger.pending) activity.active--;
    }
  }

  return Object.freeze({
    counting: "tokenizer" as const,
    encoding: customCounter ? "custom" as const : encoding,
    countTokens,
    maxToolOutputTokens: toolLimit,
    toolSource,
    ...createRetrieval(
      task, sources, integrity, catalog, countTokens, harness.guardrails.resources.maxToolOutputBytes, retrievalCapacity, memory?.contextParts,
    ),
    inject: (input: DynamicContextInput) => injectContext(task, sources, integrity, input, memory?.contextParts),
    canCompact,
    requestCompaction() {
      if (!canCompact || task.stopReason() || ledger.pending || activity.completion) return false;
      compactionRequested = true;
      return true;
    },
    compact,
    reserve,
    get usage() {
      const { usedInput, usedOutput, unconfirmedInput, unconfirmedOutput, cachedInput, cacheReportedInput, pending } = ledger;
      return Object.freeze({
        inputTokens: usedInput, outputTokens: usedOutput,
        unconfirmedInputTokens: unconfirmedInput, unconfirmedOutputTokens: unconfirmedOutput,
        cachedInputTokens: cachedInput, cacheReportedInputTokens: cacheReportedInput,
        reservedInputTokens: pending?.inputTokens ?? 0,
        reservedOutputTokens: pending?.outputTokens ?? 0,
        remainingInputTokens: Math.max(0, maxInputTokens - usedInput - unconfirmedInput - (pending?.inputTokens ?? 0)),
        remainingOutputTokens: Math.max(0, maxOutputTokens - usedOutput - unconfirmedOutput - (pending?.outputTokens ?? 0)),
      });
    },
  });
}
