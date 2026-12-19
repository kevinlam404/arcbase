export const CONTEXT_LAYERS = [
  "system",
  "domain",
  "environment",
  "tools",
  "memory",
  "task",
  "history",
] as const;

export type ContextLayer = (typeof CONTEXT_LAYERS)[number];

export const RETRIEVAL_STRATEGIES = [
  "static",
  "relevance",
  "recency",
  "hybrid",
] as const;

export type RetrievalStrategy = (typeof RETRIEVAL_STRATEGIES)[number];

export const LOADING_STRATEGIES = ["eager", "on-demand", "relevant"] as const;
export type LoadingStrategy = (typeof LOADING_STRATEGIES)[number];

export const DISCLOSURE_LEVELS = ["reference", "summary", "full"] as const;
export type DisclosureLevel = (typeof DISCLOSURE_LEVELS)[number];

export interface ContextSource {
  readonly id: string;
  readonly layer: ContextLayer;
  readonly priority: number;
  readonly maxTokens: number;
  readonly required: boolean;
  readonly retrieval: RetrievalStrategy;
  readonly loading: LoadingStrategy;
  readonly disclosure: DisclosureLevel;
}

export const COMPACTION_STRATEGIES = [
  "deduplicate",
  "clear-tool-results",
  "prune-irrelevant",
  "summarize-history",
] as const;

export type CompactionStrategy = (typeof COMPACTION_STRATEGIES)[number];

export interface CompactionPolicy {
  readonly enabled: boolean;
  readonly threshold: number;
  readonly strategies: readonly CompactionStrategy[];
  readonly preserveRecentTurns: number;
  readonly preserveSources: readonly string[];
}

export const OUTPUT_DETAIL_LEVELS = ["concise", "detailed"] as const;
export type OutputDetailLevel = (typeof OUTPUT_DETAIL_LEVELS)[number];

export interface ToolOutputPolicy {
  readonly maxTokens: number;
  readonly defaultDetail: OutputDetailLevel;
  readonly pagination: boolean;
  readonly preserveErrors: boolean;
}

export interface ContextIntegrityPolicy {
  readonly trackProvenance: true;
  readonly separateInstructionsFromData: true;
  readonly detectConflicts: boolean;
  readonly filterSensitiveData: boolean;
  readonly deduplicateSources: boolean;
}

export interface HarnessContext {
  readonly sources: readonly ContextSource[];
  readonly reservedOutputTokens: number;
  readonly compaction: CompactionPolicy;
  readonly toolOutput: ToolOutputPolicy;
  readonly integrity: ContextIntegrityPolicy;
}
