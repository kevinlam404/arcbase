import type { ContextIntegrityPolicy, ContextSource } from "@arcbase/core";
import type { ContextPart } from "./context.js";
import {
  injectedBatch, injectContext, issueContext, taskTextError,
  type DynamicContextResult, type HistoryEntry,
} from "./injection.js";
import { taskActivity, type createTask } from "./task.js";

export interface ContextDocument {
  readonly sourceId: string;
  readonly origin: string;
  readonly summary?: string;
  readonly keywords?: string;
  readonly updatedAt?: number;
  readonly load?: (signal: AbortSignal) => Promise<string>;
}

export interface RetrievalInput {
  readonly task: string;
  readonly history?: readonly HistoryEntry[];
  readonly query?: string;
  readonly limit?: number;
}

export function terms(text: string) {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu));
}

export function matchingTerms(words: ReadonlySet<string>, tokens: ReadonlySet<string>) {
  const [shorter, longer] = words.size < tokens.size ? [words, tokens] : [tokens, words];
  let matches = 0;
  for (const word of shorter) if (longer.has(word)) matches++;
  return matches;
}

type Match = {
  sourceId: string;
  requested: boolean;
  data: { type: "reference"; origin: string; disclosure: ContextSource["disclosure"]; text?: string };
};
type RetrievalFailure = Extract<DynamicContextResult, { success: false }>;
type Selection = RetrievalFailure | { success: true; matches: Match[] };
const requestedParts = new WeakSet<ContextPart>();

export function isRequestedPart(part: ContextPart) {
  return requestedParts.has(part);
}

export function createRetrieval(
  task: ReturnType<typeof createTask>,
  sources: ReadonlyMap<string, ContextSource>,
  integrity: ContextIntegrityPolicy,
  catalog: readonly ContextDocument[],
  countTokens: (text: string) => number,
  maxToolOutputBytes: number,
  capacity: (parts: readonly ContextPart[]) => RetrievalFailure | { success: true; available: number },
  loadMemory?: () => readonly ContextPart[],
) {
  const index = new Map<string, { source: ContextSource; document: ContextDocument; words: Set<string> }>();
  function buildIndex() {
    if (!Array.isArray(catalog)) return "INVALID_CONTEXT";
    for (const entry of catalog) {
      if (!entry) return "INVALID_CONTEXT";
      const document: ContextDocument = Object.freeze({ ...entry });
      const { sourceId, origin, summary, keywords, updatedAt, load } = document;
      const source = sources.get(sourceId);
      if (!source) return "UNKNOWN_SOURCE";
      if (source.layer !== "environment" && source.layer !== "domain") return "INVALID_CONTEXT";
      if (updatedAt !== undefined && (!Number.isSafeInteger(updatedAt) || updatedAt < 0)) return "INVALID_CONTEXT";
      if (source.disclosure === "full" && typeof load !== "function") return "INVALID_CONTEXT";
      if (source.disclosure === "summary" && summary === undefined) return "INVALID_CONTEXT";
      if (typeof origin !== "string") return "INVALID_CONTEXT";
      for (const field of [origin, summary, keywords]) {
        if (field === undefined) continue;
        const error = taskTextError(field, integrity.filterSensitiveData);
        if (error) return error;
      }
      const key = JSON.stringify([sourceId, origin]);
      const previous = index.get(key)?.document;
      if (previous) {
        if (previous.summary !== summary || previous.keywords !== keywords ||
            previous.updatedAt !== updatedAt || previous.load !== load) return "CONTEXT_CONFLICT";
        continue;
      }
      const words = terms([origin, summary, keywords].join(" "));
      index.set(key, { source, document, words });
    }
  }
  const indexError = buildIndex();

  async function select(
    query: string, limit: number, mode: "initial" | "requested" | "search", parts: readonly ContextPart[],
  ): Promise<Selection> {
    const stopped = task.stopReason();
    if (stopped) return { success: false, error: stopped };
    if (indexError) return { success: false, error: indexError };
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 32) {
      return { success: false, error: "INVALID_CONTEXT" };
    }
    const queryError = taskTextError(query, integrity.filterSensitiveData);
    if (queryError) return { success: false, error: queryError };
    if (taskActivity(task).completion) return { success: false, error: "TASK_BUSY" };
    const remainingInput = capacity(parts);
    if (!remainingInput.success) return remainingInput;
    let budget = remainingInput.available;
    if (!budget || !index.size) return { success: true, matches: [] };
    const tokens = terms(query);
    const target = query.trim().toLowerCase();
    const searchOnly = mode === "search";
    const ranked = [];
    for (const { source, document, words } of index.values()) {
      if (source.loading === "on-demand" && mode === "initial") continue;
      const matches = matchingTerms(words, tokens);
      const exact = mode !== "initial" && document.origin.toLowerCase() === target;
      if (!exact && !matches && (searchOnly || source.loading === "on-demand" ||
          (source.loading === "relevant" && source.retrieval !== "recency"))) continue;
      const relevance = searchOnly || source.retrieval === "relevance" || source.retrieval === "hybrid";
      const recency = source.retrieval === "recency" || source.retrieval === "hybrid";
      const requestRank = exact ? 2 : mode !== "initial" && matches ? 1 : 0;
      ranked.push({ source, document, requestRank, score: relevance ? matches : 0, date: recency ? document.updatedAt ?? 0 : 0 });
    }
    ranked.sort((a, b) => Number(b.source.required) - Number(a.source.required) ||
      b.requestRank - a.requestRank || b.source.priority - a.source.priority || b.score - a.score || b.date - a.date);
    const bestRequestRank = ranked.some(entry => entry.requestRank === 2) ? 2 : 1;
    const references: Match[] = [];
    const remaining = new Map<string, number>();
    let loads = 0;
    for (const { source, document, requestRank } of ranked) {
      if (references.length >= limit || budget <= 0) break;
      const { id: sourceId, disclosure } = source;
      const available = Math.min(budget, remaining.get(sourceId) ?? source.maxTokens);
      if (available <= 0) continue;
      let text = disclosure === "summary" ? document.summary! : document.origin;
      if (disclosure === "full") {
        if (loads >= limit) continue;
        loads++;
        try {
          text = await task.wait(signal => document.load!(signal));
        } catch {
          return { success: false, error: task.stopReason() ?? "RETRIEVAL_FAILED", sourceId };
        }
      }
      const error = taskTextError(text, integrity.filterSensitiveData);
      if (error) return { success: false, error, sourceId };
      const data: Match["data"] = { type: "reference", origin: document.origin, disclosure };
      if (disclosure !== "reference") data.text = text;
      const encoded = JSON.stringify(data);
      if (taskTextError(encoded, integrity.filterSensitiveData)) return { success: false, error: "SENSITIVE_CONTEXT", sourceId };
      let cost: number;
      try {
        cost = Buffer.byteLength(encoded) > maxToolOutputBytes ? Infinity : countTokens(encoded);
      } catch {
        return { success: false, error: "TOKEN_COUNT_FAILED", sourceId };
      }
      if (cost > available) {
        if (source.required) return { success: false, error: "SOURCE_LIMIT", sourceId };
        continue;
      }
      references.push({ sourceId, data, requested: requestRank === bestRequestRank });
      remaining.set(sourceId, available - cost);
      budget -= cost;
    }
    const interrupted = task.stopReason();
    if (interrupted) return { success: false, error: interrupted };
    return { success: true, matches: references };
  }

  async function retrieve(input: RetrievalInput): Promise<DynamicContextResult> {
    if (!input) return { success: false, error: "INVALID_CONTEXT" };
    const { task: prompt, history = [], query, limit = 8 } = input;
    const initial = injectContext(task, sources, integrity, { task: prompt, history }, loadMemory);
    if (!initial.success) return initial;
    const selection = query === undefined
      ? await select(prompt, limit, "initial", initial.parts)
      : await select(query, limit, "requested", initial.parts);
    if (!selection.success) return selection;
    const stopped = task.stopReason();
    if (stopped) return { success: false, error: stopped };
    if (!selection.matches.length) return initial;
    const references = selection.matches.map(({ sourceId, data, requested }) => {
      const part = { sourceId, text: JSON.stringify(data) };
      if (requested) requestedParts.add(part);
      return part;
    });
    references.sort((a, b) => sources.get(b.sourceId)!.priority - sources.get(a.sourceId)!.priority);
    const workspace = injectedBatch(initial.parts[0]!)!.workspace;
    return issueContext(task, workspace, [...references, ...initial.parts]);
  }

  return {
    retrieve,
    searchCatalog: (query: string, limit: number) => select(query, limit, "search", []),
    hasCatalog: index.size > 0 && !indexError,
  };
}
