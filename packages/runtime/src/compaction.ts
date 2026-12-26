import { createHash } from "node:crypto";
import type { ContextSource, MemoryEntry } from "@arcbase/core";
import type { ContextPart, TokenCounter } from "./context.js";
import { historyEntry, taskTextError } from "./injection.js";

export type SummarySlot = "objective" | "decision" | "completed" | "issue" | "file" | "next" | "preference" | "note";

export interface SummaryExcerpt {
  readonly id: number;
  readonly sourceId: string;
  readonly index: number;
  readonly turn: number;
  readonly role: "user" | "assistant";
  readonly slot: SummarySlot;
  readonly text: string;
  readonly required: boolean;
  readonly partial: boolean;
}

export type HistorySummarizer = (
  excerpts: readonly SummaryExcerpt[], signal: AbortSignal,
) => Promise<readonly number[]>;

export interface MemoryCandidate extends Pick<MemoryEntry, "content" | "tags" | "sources"> {
  readonly slot: SummarySlot;
  readonly type: "episodic";
  readonly scope: "session";
  readonly verified: false;
  readonly partial: boolean;
  readonly role: SummaryExcerpt["role"];
  readonly turn: number;
  readonly index: number;
}

export interface HistorySummary {
  readonly sourceId: string;
  readonly indices: readonly number[];
  readonly beforeTokens: number;
  readonly afterTokens: number;
  readonly savedTokens: number;
  readonly candidates: readonly MemoryCandidate[];
}

function classify(text: string): SummarySlot {
  if (/^(objective|goal|task)\s*:/i.test(text)) return "objective";
  if (/^(decision|decided|constraint|requirement)\s*:/i.test(text)) return "decision";
  if (/^(done|completed|verified)\s*:/i.test(text)) return "completed";
  if (/^(issue|failure|error|blocked|blocker|open issue)\s*:/i.test(text)) return "issue";
  if (/^(file|files|modified files?)\s*:/i.test(text)) return "file";
  if (/^(next|next steps?|todo|remaining)\s*:/i.test(text)) return "next";
  if (/^preference\s*:/i.test(text)) return "preference";
  return "note";
}

function memoryCandidate(excerpt: SummaryExcerpt, source: MemoryEntry["sources"][0]): MemoryCandidate {
  const { index, turn, role, slot, text } = excerpt;
  return Object.freeze({
    slot, scope: "session", type: "episodic", verified: false, role, turn, index,
    content: text, partial: excerpt.partial, tags: Object.freeze([slot]), sources: Object.freeze([source] as const),
  });
}

interface HistoryGroup {
  source: ContextSource;
  indices: number[];
  excerpts: SummaryExcerpt[];
  original: number;
  admitted: number;
  needed: boolean;
}

function encodeSummary(items: readonly SummaryExcerpt[]) {
  return JSON.stringify({
    type: "history-summary", verified: false,
    entries: items.map(({ slot, role, text, partial }) => ({ slot, role, text, partial: partial || undefined })),
  });
}

interface CompactionInput {
  parts: readonly ContextPart[];
  measured: readonly (ContextPart & { tokens: number })[];
  sources: ReadonlyMap<string, ContextSource>;
  preserved: ReadonlySet<string>;
  recent: ReadonlySet<number>;
  omitted: ReadonlyMap<number, string>;
  remaining: ReadonlyMap<ContextSource, number>;
  threshold: number;
  windowPressure: boolean;
  force: boolean;
  customSelection: boolean;
}

const maxNoteLength = 512;

export function prepareCompaction({
  parts, measured, sources, preserved, recent, omitted, remaining, threshold, windowPressure, force, customSelection,
}: CompactionInput) {
  const groups: HistoryGroup[] = [];
  const pressuredSources = new Set<ContextSource>();
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!;
    if (part.kind === "tool-result" || recent.has(index) || !historyEntry(part)) continue;
    const source = sources.get(part.sourceId)!;
    if (source.required || preserved.has(source.id) || source.disclosure === "reference") continue;
    let group = groups.at(-1);
    if (group?.source !== source || group.indices.at(-1) !== index - 1) {
      group = { source, indices: [], excerpts: [], original: 0, admitted: 0, needed: false };
      groups.push(group);
    }
    group.indices.push(index);
    group.original += measured[index]!.tokens;
    if (!omitted.has(index)) group.admitted += measured[index]!.tokens;
    else pressuredSources.add(source);
  }

  const excerpts: SummaryExcerpt[] = [];
  const provenance = new Map<number, MemoryEntry["sources"][0]>();
  const observedAt = new Date().toISOString();
  const activeGroups: HistoryGroup[] = [];
  for (const group of groups) {
    const { source } = group;
    const used = source.maxTokens - (remaining.get(source) ?? source.maxTokens);
    const needed = windowPressure || used / source.maxTokens >= threshold || pressuredSources.has(source);
    group.needed = needed;
    if (!needed && !force) continue;
    activeGroups.push(group);
    for (const index of group.indices) {
      const part = parts[index]!;
      const { turn, messageId } = historyEntry(part)!;
      const message: { role: SummaryExcerpt["role"]; text: string } = JSON.parse(part.text);
      if (taskTextError(message.text, true) || (messageId !== undefined && taskTextError(messageId, true))) {
        return { error: "SENSITIVE_CONTEXT" } as const;
      }
      const digest = createHash("sha256").update(part.text).digest("hex");
      provenance.set(index, Object.freeze({
        type: "summary", reference: JSON.stringify([source.id, message.role, messageId ?? null, digest]), observedAt,
      }));
      let hasExcerpt = false;
      for (const line of message.text.split(/\r?\n/)) {
        const clean = line.trim();
        if (!clean) continue;
        const slot = classify(clean);
        if (!customSelection && hasExcerpt && slot === "note") continue;
        const sentences = slot === "note" ? clean.split(/(?<=[.!?])\s+/u, customSelection ? undefined : 1) : [clean];
        for (const sentence of sentences) {
          const boundary = !customSelection && slot === "note" && sentence.length > maxNoteLength
            ? sentence.lastIndexOf(" ", maxNoteLength) : -1;
          const partial = boundary > 0;
          const text = partial ? sentence.slice(0, boundary) : sentence;
          const excerpt = Object.freeze({
            id: excerpts.length, sourceId: source.id, index, turn, role: message.role, slot, text, partial, required: slot !== "note",
          });
          excerpts.push(excerpt);
          group.excerpts.push(excerpt);
          hasExcerpt = true;
        }
      }
    }
  }
  const admissionOrder = [...activeGroups].sort((a, b) =>
    Number(a.original !== a.admitted) - Number(b.original !== b.admitted));

  function finish(ids: readonly number[] | undefined, countTokens: TokenCounter, available: number) {
    if (ids !== undefined && (!Array.isArray(ids) || ids.length > excerpts.length)) return;
    const selected = new Set<number>();
    if (ids !== undefined) {
      for (const id of ids) {
        if (!Number.isSafeInteger(id) || !excerpts[id] || selected.has(id)) return;
        selected.add(id);
      }
    }
    const summaries: HistorySummary[] = [];
    const replacements = new Map<number, { sourceId: string; text: string; tokens: number }>();
    const sourceBudgets = new Map<ContextSource, number>();
    let unresolved = false;
    for (const { source, indices, excerpts: items, original, admitted, needed } of admissionOrder) {
      const covered = new Set<number>();
      let kept: SummaryExcerpt[] = [];
      for (const item of items) {
        const include = ids === undefined || selected.has(item.id);
        if (item.required && !include) return;
        if (!include) continue;
        kept.push(item);
        covered.add(item.index);
      }
      if (covered.size !== indices.length) return;
      const sourceSpace = sourceBudgets.get(source) ?? remaining.get(source) ?? source.maxTokens;
      const limit = Math.min(original - 1, sourceSpace + admitted, available + admitted);
      let text = encodeSummary(kept);
      let tokens = countTokens(text);
      while (needed && !customSelection && tokens > limit) {
        const optional = kept.filter(item => !item.required && item.index !== indices[0]);
        if (!optional.length) break;
        const drop = new Set(optional.slice(0, Math.ceil(optional.length / 2)));
        kept = kept.filter(item => !drop.has(item));
        text = encodeSummary(kept);
        tokens = countTokens(text);
      }
      if (tokens > limit) {
        if (original > admitted) unresolved = true;
        continue;
      }
      available += admitted - tokens;
      sourceBudgets.set(source, sourceSpace + admitted - tokens);
      replacements.set(indices[0]!, Object.freeze({ sourceId: source.id, text, tokens }));
      summaries.push(Object.freeze({
        sourceId: source.id, indices: Object.freeze(indices), beforeTokens: original, afterTokens: tokens,
        savedTokens: original - tokens, candidates: Object.freeze(kept.map(item => memoryCandidate(item, provenance.get(item.index)!))),
      }));
    }
    unresolved ||= activeGroups.some(({ source }) => {
      const space = sourceBudgets.get(source) ?? remaining.get(source) ?? source.maxTokens;
      return (source.maxTokens - space) / source.maxTokens >= threshold;
    });
    summaries.sort((a, b) => a.indices[0]! - b.indices[0]!);
    return { summaries: Object.freeze(summaries), replacements, available, unresolved };
  }

  return { excerpts: Object.freeze(excerpts), finish };
}
