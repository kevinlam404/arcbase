import type { ContextPart, TokenUsage } from "../context.js";
import { containsCredential } from "../sensitive-data.js";
import type { ToolDefinition } from "../tool-definitions.js";

export interface ModelRequest {
  readonly instructions: string;
  readonly input: readonly ContextPart[];
  readonly tools: readonly ToolDefinition[];
  readonly reporting?: boolean;
  readonly maxOutputTokens: number;
  readonly promptCacheKey?: string;
  readonly toolCallHistory?: readonly (readonly ModelToolCall[])[];
}

export interface ModelToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

export interface ModelReply {
  readonly status: "completed" | "incomplete" | "refused";
  readonly incompleteReason?: ModelIncompleteReason;
  readonly text: string;
  readonly toolCalls: readonly ModelToolCall[];
  readonly usage: TokenUsage;
}

export type ModelIncompleteReason = "output_limit" | "message_limit" | "content_filter" | "steered" | "reasoning_deadline" | "unknown";

export interface ModelPricing {
  readonly maxInputUsdPerMillion: number;
  readonly maxOutputUsdPerMillion: number;
}

export interface ModelProviderOptions {
  readonly apiKey: string;
  readonly model: string;
  readonly pricing?: ModelPricing;
  readonly fetch?: typeof globalThis.fetch;
}

export type ModelProviderResult =
  | { readonly success: true; readonly data: ModelReply }
  | {
      readonly success: false;
      readonly error: "PROVIDER_REQUEST_FAILED" | "PROVIDER_HTTP_ERROR" | "PROVIDER_RESPONSE_FAILED" |
        "PROVIDER_BILLING_MISMATCH" | "INVALID_MODEL_RESPONSE" | "SENSITIVE_CONTEXT";
      readonly statusCode?: number;
      readonly usage?: TokenUsage;
    };

export interface ModelProvider {
  readonly pricing?: ModelPricing;
  readonly maxBillableTokensPerTurn?: number;
  readonly countInputTokens?: (request: ModelRequest, signal: AbortSignal) => Promise<number>;
  readonly generate: (request: ModelRequest, signal: AbortSignal) => Promise<ModelProviderResult>;
}

export class SensitiveModelInputError extends Error {
  constructor() {
    super("Sensitive model input was blocked.");
  }
}

export function hasSensitiveModelInput(request: ModelRequest) {
  return containsCredential(request.instructions) ||
    request.input.some(part => containsCredential(part.text) || containsCredential(part.sourceId)) ||
    containsCredential(JSON.stringify(request.tools)) ||
    (request.promptCacheKey !== undefined && containsCredential(request.promptCacheKey));
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function tokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function readModelUsage(inputTokens: unknown, outputTokens: unknown, cachedInputTokens: unknown): TokenUsage | undefined {
  if (!tokenCount(inputTokens) || !tokenCount(outputTokens)) return undefined;
  if (!tokenCount(cachedInputTokens) || cachedInputTokens > inputTokens) return { inputTokens, outputTokens };
  return { inputTokens, outputTokens, cachedInputTokens };
}
