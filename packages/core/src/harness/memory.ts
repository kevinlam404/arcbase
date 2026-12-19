export const MEMORY_SCOPES = ["session", "user", "project", "organization"] as const;
export type MemoryScope = (typeof MEMORY_SCOPES)[number];

export const MEMORY_TYPES = ["episodic", "semantic", "procedural"] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

export const MEMORY_WRITE_MODES = ["automatic", "require-approval", "disabled"] as const;
export type MemoryWriteMode = (typeof MEMORY_WRITE_MODES)[number];

export interface MemorySource {
  readonly type: "user" | "document" | "tool" | "summary";
  readonly reference: string;
  readonly observedAt: string;
}

export interface MemoryEntry {
  readonly id: string;
  readonly scope: MemoryScope;
  readonly scopeId: string;
  readonly type: MemoryType;
  readonly content: string;
  readonly tags: readonly string[];
  readonly sources: readonly [MemorySource, ...MemorySource[]];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastVerifiedAt?: string;
  readonly expiresAt?: string;
}

export interface MemoryRetention {
  readonly maxEntries: number;
  readonly maxEntryBytes: number;
  readonly maxAgeDays?: number;
}

export type MemoryScopeConfig =
  | { readonly enabled: false; readonly writeMode: "disabled" }
  | {
      readonly enabled: true;
      readonly writeMode: MemoryWriteMode;
      readonly allowedTypes: readonly MemoryType[];
      readonly retention: MemoryRetention;
    };

export interface MemoryRetrieval {
  readonly contextSourceId: string;
  readonly scope: MemoryScope;
  readonly maxResults: number;
  readonly loadIndexAtSessionStart: boolean;
  readonly loadDetailsOnDemand: boolean;
  readonly excludeExpired: true;
  readonly deduplicate: boolean;
}

export interface MemoryMaintenance {
  readonly trigger: "manual" | "session-end";
  readonly pruneExpired: boolean;
  readonly reviewAfterDays: number;
  readonly onConflict: "require-review" | "reject";
}

export interface MemoryIntegrity {
  readonly validateBeforeWrite: true;
  readonly excludeSecrets: true;
  readonly isolateScopes: true;
  readonly requireVerifiedSources: true;
  readonly injectAsData: true;
}

export interface HarnessMemory {
  readonly scopes: Readonly<Record<MemoryScope, MemoryScopeConfig>>;
  readonly retrieval: readonly MemoryRetrieval[];
  readonly maintenance: MemoryMaintenance;
  readonly integrity: MemoryIntegrity;
}
