import type { ModelIncompleteReason, ModelPricing, ModelProvider, ModelProviderResult, ModelRequest, ModelToolCall } from "./provider.js";
import { hasSensitiveModelInput, isRecord, readModelUsage, SensitiveModelInputError } from "./provider.js";

export interface OpenAIProviderOptions {
  readonly apiKey: string;
  readonly model: string;
  readonly pricing?: ModelPricing;
  readonly fetch?: typeof globalThis.fetch;
}

function incompleteReason(details: unknown): ModelIncompleteReason {
  switch (isRecord(details) ? details.reason : undefined) {
    case "max_output_tokens": return "output_limit";
    case "max_messages": return "message_limit";
    case "content_filter": return "content_filter";
    case "steered": return "steered";
    case "reasoning_deadline_exceeded": return "reasoning_deadline";
    default: return "unknown";
  }
}

function parseResponse(body: unknown, pricedModel?: string): ModelProviderResult {
  if (!isRecord(body)) return { success: false, error: "INVALID_MODEL_RESPONSE" };
  const raw = body.usage;
  const usage = isRecord(raw) ? readModelUsage(
    raw.input_tokens, raw.output_tokens,
    isRecord(raw.input_tokens_details) ? raw.input_tokens_details.cached_tokens : undefined,
  ) : undefined;
  const invalid = { success: false, error: "INVALID_MODEL_RESPONSE", ...(usage && { usage }) } as const;
  if (pricedModel !== undefined && (usage || body.status === "completed" || body.status === "incomplete") &&
      (body.model !== pricedModel || body.service_tier !== "default")) {
    return { success: false, error: "PROVIDER_BILLING_MISMATCH", ...(usage && { usage }) };
  }
  if (body.status === "failed" || body.status === "cancelled") {
    return { success: false, error: "PROVIDER_RESPONSE_FAILED", ...(usage && { usage }) };
  }
  if (!usage || !Array.isArray(body.output) || (body.status !== "completed" && body.status !== "incomplete")) return invalid;

  const partial = body.status === "incomplete";
  const text: string[] = [];
  const refusals: string[] = [];
  const calls: ModelToolCall[] = [];
  const ids = new Set<string>();
  for (const item of body.output) {
    if (!isRecord(item)) return invalid;
    if (item.type === "reasoning") continue;
    if (item.type === "function_call") {
      if (partial) continue;
      const { call_id: id, name, arguments: rawArguments, status } = item;
      if (typeof id !== "string" || !id.trim() || ids.has(id) || typeof name !== "string" || !name.trim() ||
          typeof rawArguments !== "string" || (status !== undefined && status !== "completed")) return invalid;
      try {
        const args: unknown = JSON.parse(rawArguments);
        if (!isRecord(args)) return invalid;
        ids.add(id);
        calls.push({ id, name, arguments: args });
      } catch {
        return invalid;
      }
      continue;
    }
    if (item.type !== "message" || item.role !== "assistant" || !Array.isArray(item.content) ||
        (!partial && item.status !== undefined && item.status !== "completed")) return invalid;
    for (const content of item.content) {
      if (!isRecord(content)) return invalid;
      if (content.type === "output_text" && typeof content.text === "string") text.push(content.text);
      else if (content.type === "refusal" && typeof content.refusal === "string") refusals.push(content.refusal);
      else return invalid;
    }
  }
  const status = refusals.length ? "refused" : partial ? "incomplete" : "completed";
  if (status === "completed" && !text.some(value => value.trim()) && !calls.length) return invalid;
  return {
    success: true,
    data: {
      status, text: (refusals.length ? refusals : text).join("\n"), toolCalls: status === "completed" ? calls : [], usage,
      ...(partial && { incompleteReason: incompleteReason(body.incomplete_details) }),
    },
  };
}

export function createOpenAIProvider(options: OpenAIProviderOptions): ModelProvider {
  const { apiKey, model, fetch: transport = globalThis.fetch } = options;
  if (typeof apiKey !== "string" || !apiKey.trim() || typeof model !== "string" || !model.trim()) {
    throw new TypeError("OpenAI requires an API key and model.");
  }
  const pricing = options.pricing && Object.freeze({ ...options.pricing });
  const encodedKey = JSON.stringify(apiKey).slice(1, -1);
  const responsesUrl = "https://api.openai.com/v1/responses";
  const requestBody = (request: ModelRequest) => ({
    model,
    instructions: request.instructions,
    input: request.input.map(part => ({ role: "user", content: part.text })),
    tools: request.tools.map(tool => ({ ...tool, type: "function", strict: false })),
    parallel_tool_calls: false,
  });
  function serialize(request: ModelRequest, body: object) {
    const payload = JSON.stringify(body);
    if (hasSensitiveModelInput(request) || payload.includes(encodedKey)) throw new SensitiveModelInputError();
    return payload;
  }

  async function post(url: string, body: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const response = await transport(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body,
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { status: response.status, ok: false } as const;
    }
    const payload: unknown = await response.json().catch(() => undefined);
    signal.throwIfAborted();
    return { ok: true, payload } as const;
  }

  return Object.freeze<ModelProvider>({
    ...(pricing && { pricing }),
    async countInputTokens(request, signal) {
      const response = await post(responsesUrl + "/input_tokens", serialize(request, requestBody(request)), signal);
      const count = response.ok && isRecord(response.payload) ? response.payload.input_tokens : undefined;
      const usage = readModelUsage(count, 0, undefined);
      if (!usage) throw new Error("OpenAI did not report a valid input token count.");
      return usage.inputTokens;
    },
    async generate(request, signal) {
      try {
        const body = serialize(request, {
          ...requestBody(request),
          max_output_tokens: request.maxOutputTokens,
          store: false,
          ...(pricing && { service_tier: "default" }),
          ...(request.promptCacheKey && { prompt_cache_key: request.promptCacheKey }),
        });
        const response = await post(responsesUrl, body, signal);
        if (!response.ok) return { success: false, error: "PROVIDER_HTTP_ERROR", statusCode: response.status };
        return parseResponse(response.payload, pricing ? model : undefined);
      } catch (error) {
        return { success: false, error: error instanceof SensitiveModelInputError ? "SENSITIVE_CONTEXT" : "PROVIDER_REQUEST_FAILED" };
      }
    },
  });
}
