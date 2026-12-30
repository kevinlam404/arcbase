import type { CompactionPolicy, ContextSource } from "@arcbase/core";
import type { ToolResult } from "./execution.js";
import type { ContextPart } from "./context.js";
import { historyEntry } from "./injection.js";
import { matchingTerms, terms } from "./retrieval.js";

const retentionOrder = ["OLD_TOOL_RESULT", "IRRELEVANT_TOOL_RESULT", "DUPLICATE_TOOL_RESULT"] as const;
export type PruningReason = (typeof retentionOrder)[number];

export function historyOrder(candidates: ReadonlyMap<number, PruningReason>, a: number, b: number) {
  return retentionOrder.indexOf(candidates.get(a)!) - retentionOrder.indexOf(candidates.get(b)!) || b - a;
}

function matchesOutput(snapshot: string, query: ReadonlySet<string>) {
  const result: ToolResult = JSON.parse(snapshot);
  const pending: unknown[] = [result.success ? result.data : result.error];
  while (pending.length) {
    const value = pending.pop();
    if (value && typeof value === "object") {
      for (const field of Object.values(value)) pending.push(field);
    } else if (value != null && matchingTerms(terms(String(value)), query)) {
      return true;
    }
  }
  return false;
}

type OutputGroup = { retained: boolean; exactQuery: boolean };
const queryTools = new Set(["read", "list", "grep", "glob"]);

export function createHistoryPruner(
  policy: CompactionPolicy, preserveErrors: boolean, sources: ReadonlyMap<string, ContextSource>, preserved: ReadonlySet<string>,
) {
  const strategies = new Set(policy.enabled ? policy.strategies : []);
  const deduplicate = strategies.has("deduplicate");
  const pruneIrrelevant = strategies.has("prune-irrelevant");
  const clearResults = strategies.has("clear-tool-results");
  const recentTurns = policy.preserveRecentTurns;

  return function planHistory(parts: readonly ContextPart[], prune: boolean) {
    const protectedIndices = new Set<number>();
    const candidates = new Map<number, PruningReason>();
    const outputGroups = new Map<number, OutputGroup>();
    const plan = { protectedIndices, candidates, outputGroups };
    if (!strategies.size) return plan;

    const seen = new Map<string, Map<string, OutputGroup>>();
    const query = prune && pruneIrrelevant ? terms(parts.at(-1)?.text ?? "") : new Set<string>();
    let latestTurn = 0;
    for (let index = parts.length - 1; index >= 0; index--) {
      const part = parts[index]!;
      const entry = historyEntry(part);
      if (!entry) continue;
      if (!latestTurn) latestTurn = entry.turn;
      const source = sources.get(part.sourceId)!;
      const protectedTurn = latestTurn - entry.turn < recentTurns;
      if (protectedTurn) protectedIndices.add(index);
      if (preserved.has(source.id)) continue;
      if (!entry.toolId || !entry.snapshot || source.required || (preserveErrors && entry.failed)) continue;
      const exactQuery = deduplicate && !entry.failed && entry.argumentsKey !== undefined && queryTools.has(entry.toolId);
      if (!prune && !exactQuery) continue;

      let duplicate = false;
      if (deduplicate) {
        const key = JSON.stringify([source.id, entry.toolId, entry.argumentsKey]);
        const outputs = seen.get(key) ?? new Map<string, OutputGroup>();
        const existing = outputs.get(entry.snapshot);
        const group = existing ?? { retained: false, exactQuery };
        duplicate = existing !== undefined;
        outputs.set(entry.snapshot, group);
        outputGroups.set(index, group);
        seen.set(key, outputs);
      }
      if (protectedTurn || (!prune && !duplicate)) continue;
      if (duplicate) {
        candidates.set(index, "DUPLICATE_TOOL_RESULT");
      } else if (query.size && !matchesOutput(entry.snapshot, query)) {
        candidates.set(index, "IRRELEVANT_TOOL_RESULT");
      } else if (clearResults) {
        candidates.set(index, "OLD_TOOL_RESULT");
      }
    }
    return plan;
  };
}
