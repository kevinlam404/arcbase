import { createHash, randomUUID } from "node:crypto";
import type { ContextPart } from "./context.js";

export interface PromptCachePrefix {
  readonly key: string;
  readonly partCount: number;
  readonly estimatedTokens: number;
}

export function createPromptCachePrefix() {
  const scope = randomUUID();
  return (parts: readonly (ContextPart & { readonly tokens: number })[]): PromptCachePrefix => {
    const content = parts.map(({ sourceId, kind, text }) => [sourceId, kind, text]);
    const key = createHash("sha256").update(JSON.stringify([scope, content])).digest("hex");
    return Object.freeze({
      key,
      partCount: parts.length,
      estimatedTokens: parts.reduce((total, part) => total + part.tokens, 0),
    });
  };
}
