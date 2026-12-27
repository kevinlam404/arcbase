import type { ModelPricing, ModelProvider, ModelProviderResult, ModelRequest, ModelToolCall } from "./provider.js";
import { hasSensitiveModelInput, isRecord, readModelUsage, SensitiveModelInputError } from "./provider.js";

export interface AnthropicProviderOptions {
  readonly apiKey: string;
  readonly model: string;
  readonly pricing?: ModelPricing;
  readonly fetch?: typeof globalThis.fetch;
}

function anthropicUsage(raw: Record<string, unknown>) {
  const usage = readModelUsage(raw.input_tokens, raw.output_tokens, undefined);
  const cache = readModelUsage(raw.cache_creation_input_tokens ?? 0, raw.cache_read_input_tokens ?? 0, undefined);
  if (!usage || !cache) return undefined;
  return readModelUsage(
    usage.inputTokens + cache.inputTokens + cache.outputTokens, usage.outputTokens, raw.cache_read_input_tokens,
  );
}

function parseMessage(body: unknown, pricedModel?: string): ModelProviderResult {
  if (!isRecord(body)) return { success: false, error: "INVALID_MODEL_RESPONSE" };
  const raw = isRecord(body.usage) ? body.usage : undefined;
  const usage = raw && anthropicUsage(raw);
  const accounted = usage ? { usage } : {};
  const invalid = { success: false, error: "INVALID_MODEL_RESPONSE", ...accounted } as const;
  if (pricedModel !== undefined && (raw || body.type === "message") && (
    body.model !== pricedModel ||
    (raw?.service_tier != null && raw.service_tier !== "standard") ||
    (raw?.speed != null && raw.speed !== "standard") ||
    (raw?.cache_creation_input_tokens ?? 0) !== 0
  )) {
    return { success: false, error: "PROVIDER_BILLING_MISMATCH", ...accounted };
  }
  if (body.type === "error") return { success: false, error: "PROVIDER_RESPONSE_FAILED", ...accounted };
  if (!usage || body.type !== "message" || body.role !== "assistant" || !Array.isArray(body.content)) return invalid;

  const reason = body.stop_reason;
  if (reason === "refusal") {
    return { success: true, data: { status: "refused", text: "", toolCalls: [], usage } };
  }
  if (reason === "max_tokens" || reason === "model_context_window_exceeded" || reason === "pause_turn") {
    return {
      success: true,
      data: { status: "incomplete", incompleteReason: reason === "pause_turn" ? "unknown" : "output_limit", text: "", toolCalls: [], usage },
    };
  }
  if (reason !== "tool_use" && reason !== "end_turn" && reason !== "stop_sequence") {
    return { success: false, error: "PROVIDER_RESPONSE_FAILED", usage };
  }

  const text: string[] = [];
  const toolCalls: ModelToolCall[] = [];
  const ids = new Set<string>();
  for (const block of body.content) {
    if (!isRecord(block)) return invalid;
    if (block.type === "thinking" || block.type === "redacted_thinking") continue;
    if (block.type === "text" && typeof block.text === "string") {
      text.push(block.text);
      continue;
    }
    if (block.type !== "tool_use" || reason !== "tool_use") return invalid;
    const { id, name, input: args } = block;
    if (typeof id !== "string" || !id.trim() || ids.has(id) ||
        typeof name !== "string" || !name.trim() || !isRecord(args)) return invalid;
    ids.add(id);
    toolCalls.push({ id, name, arguments: args });
  }
  if (!usage.outputTokens || (reason === "tool_use" ? !toolCalls.length : !text.some(part => part.trim()))) return invalid;
  return { success: true, data: { status: "completed", text: text.join(""), toolCalls, usage } };
}

export function createAnthropicProvider(options: AnthropicProviderOptions): ModelProvider {
  const { apiKey, model, fetch: transport = globalThis.fetch } = options;
  if (typeof apiKey !== "string" || !apiKey.trim() || typeof model !== "string" ||
      !/^claude-[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(model) || model.includes(apiKey)) {
    throw new TypeError("Anthropic requires an API key and a valid Claude model ID.");
  }
  const pricing = options.pricing && Object.freeze({ ...options.pricing });
  const endpoint = "https://api.anthropic.com/v1/messages";
  const encodedKey = JSON.stringify(apiKey).slice(1, -1);
  const message = (request: ModelRequest) => ({
    model,
    system: request.instructions,
    messages: [{ role: "user", content: request.input.map(part => ({ type: "text", text: part.text })) }],
    ...(request.tools.length && { tools: request.tools.map(({ name, description, parameters }) => ({
      name, description, input_schema: parameters,
    })) }),
  });

  async function post(url: string, request: ModelRequest, body: object, signal: AbortSignal) {
    signal.throwIfAborted();
    const payload = JSON.stringify(body);
    if (hasSensitiveModelInput(request) || payload.includes(encodedKey)) throw new SensitiveModelInputError();
    const response = await transport(url, {
      method: "POST",
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "Content-Type": "application/json" },
      body: payload,
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, status: response.status } as const;
    }
    const data: unknown = await response.json().catch(() => undefined);
    signal.throwIfAborted();
    return { ok: true, data } as const;
  }

  return Object.freeze<ModelProvider>({
    ...(pricing && { pricing }),
    async countInputTokens(request, signal) {
      const response = await post(endpoint + "/count_tokens", request, message(request), signal);
      const usage = response.ok && isRecord(response.data) && readModelUsage(response.data.input_tokens, 0, undefined);
      if (!usage || !usage.inputTokens) throw new Error("Anthropic did not report a valid input token estimate.");
      const estimate = usage.inputTokens;
      // Claude's count is an estimate. Leave headroom until the runtime settles actual usage.
      const reserved = estimate + Math.max(32, Math.ceil(estimate / 20));
      if (!Number.isSafeInteger(reserved)) throw new Error("Anthropic input token estimate exceeds the supported range.");
      return reserved;
    },
    async generate(request, signal) {
      try {
        const response = await post(endpoint, request, {
          ...message(request),
          max_tokens: request.maxOutputTokens,
          ...(pricing && { service_tier: "standard_only" }),
        }, signal);
        if (!response.ok) return { success: false, error: "PROVIDER_HTTP_ERROR", statusCode: response.status };
        return parseMessage(response.data, pricing ? model : undefined);
      } catch (error) {
        return { success: false, error: error instanceof SensitiveModelInputError ? "SENSITIVE_CONTEXT" : "PROVIDER_REQUEST_FAILED" };
      }
    },
  });
}
