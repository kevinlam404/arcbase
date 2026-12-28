import type { ModelIncompleteReason, ModelPricing, ModelProvider, ModelProviderResult, ModelRequest, ModelToolCall } from "./provider.js";
import { hasSensitiveModelInput, isRecord, readModelUsage, SensitiveModelInputError } from "./provider.js";
import { modelCost } from "./cost.js";

export interface ResponsesProviderOptions {
  readonly apiKey: string;
  readonly model: string;
  readonly pricing?: ModelPricing;
  readonly fetch?: typeof globalThis.fetch;
}

const endpoints = {
  openai: "https://api.openai.com/v1/responses",
  grok: "https://api.grok.com/v1/responses",
  kimi: "https://api.moonshot.ai/v1/responses",
  muse: "https://api.meta.ai/v1/responses",
  deepseek: "https://api.deepseek.com/responses",
} as const;

type ResponsesProvider = keyof typeof endpoints;

const grokContextWindows = new Map([
  ["grok-4.3", 1_000_000],
  ["grok-4.5", 500_000],
  ["grok-4.6", 500_000],
  ["grok-4.7", 500_000],
]);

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

function parseResponse(
  body: unknown, provider: ResponsesProvider, model: string, pricing?: ModelPricing,
): ModelProviderResult {
  if (!isRecord(body)) return { success: false, error: "INVALID_MODEL_RESPONSE" };
  const raw = body.usage;
  const usage = isRecord(raw) ? readModelUsage(
    raw.input_tokens, raw.output_tokens,
    isRecord(raw.input_tokens_details) ? raw.input_tokens_details.cached_tokens : undefined,
  ) : undefined;
  const invalid = { success: false, error: "INVALID_MODEL_RESPONSE", ...(usage && { usage }) } as const;
  const nonstandardTier = provider === "openai" ? body.service_tier !== "default" :
    body.service_tier != null && body.service_tier !== "default" && body.service_tier !== "standard";
  const cache = isRecord(body.prompt_cache_options) ? body.prompt_cache_options : undefined;
  const costTicks = provider === "grok" && isRecord(raw) ? raw.cost_in_usd_ticks : undefined;
  const rates = modelCost(pricing);
  const aboveRates = costTicks !== undefined && (!usage || !rates || typeof costTicks !== "number" ||
    !Number.isSafeInteger(costTicks) || costTicks < 0 || BigInt(costTicks) * 100n > rates(usage.inputTokens, usage.outputTokens));
  if (pricing && (usage || body.status === "completed" || body.status === "incomplete") &&
      (body.model !== model || nonstandardTier || aboveRates ||
        (provider === "kimi" && cache?.ttl != null && cache.ttl !== "5m"))) {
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

export function createResponsesProvider(provider: ResponsesProvider, options: ResponsesProviderOptions): ModelProvider {
  const { apiKey, model, fetch: transport = globalThis.fetch } = options;
  if (typeof apiKey !== "string" || !apiKey.trim() || typeof model !== "string" || !model.trim() ||
      (provider !== "openai" && model.includes(apiKey))) {
    throw new TypeError("A provider API key and model are required.");
  }
  const maxBillableTokensPerTurn = provider === "grok" ? grokContextWindows.get(model) : undefined;
  if (provider === "grok" && maxBillableTokensPerTurn === undefined) {
    throw new TypeError("Choose a Grok model with a supported billing limit.");
  }
  const pricing = options.pricing && Object.freeze({ ...options.pricing });
  const encodedKey = JSON.stringify(apiKey).slice(1, -1);
  const responsesUrl = endpoints[provider];
  function requestBody(request: ModelRequest) {
    const input = request.input.map(part => ({ role: "user", content: part.text }));
    const tools = request.tools.map(tool => ({ ...tool, type: "function", strict: false }));
    if (provider === "grok") {
      return { model, input: [{ role: "system", content: request.instructions }, ...input], tools, parallel_tool_calls: false };
    }
    if (provider === "deepseek") {
      return { model, instructions: request.instructions, input, tools, reasoning: { effort: "none" } };
    }
    return {
      model, instructions: request.instructions, input, tools,
      ...(provider !== "kimi" && { parallel_tool_calls: false }),
    };
  }
  function generationOptions(request: ModelRequest) {
    const max_output_tokens = request.maxOutputTokens;
    switch (provider) {
      case "deepseek": return { max_output_tokens };
      case "kimi": return { max_output_tokens, prompt_cache_options: { mode: "implicit", ttl: "5m" } };
      case "grok": return { max_output_tokens, store: false, reasoning: { effort: model === "grok-4.3" ? "none" : "low" } };
      case "muse": return { max_output_tokens, store: false };
      case "openai": return {
        max_output_tokens,
        store: false,
        ...(pricing && { service_tier: "default" }),
        ...(request.promptCacheKey && { prompt_cache_key: request.promptCacheKey }),
      };
    }
  }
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
    ...(maxBillableTokensPerTurn !== undefined && { maxBillableTokensPerTurn }),
    async countInputTokens(request, signal) {
      signal.throwIfAborted();
      const prompt = requestBody(request);
      const serialized = serialize(request, prompt);
      if (provider === "deepseek") {
        // Allow for every serialized byte and the provider's prompt framing.
        return Buffer.byteLength(serialized, "utf8") + tokenEstimateHeadroom(request);
      }
      let count: unknown;
      if (provider === "grok") {
        const response = await post(
          "https://api.grok.com/v1/tokenize-text", serialize(request, { model, text: serialized }), signal,
        );
        if (response.ok && isRecord(response.payload) && Array.isArray(response.payload.token_ids)) {
          count = response.payload.token_ids.length;
        }
      } else if (provider === "kimi") {
        const tools = prompt.tools.length ? "\n" + JSON.stringify(prompt.tools) : "";
        const messages = [{ role: "system", content: request.instructions + tools }, ...prompt.input];
        const response = await post(
          "https://api.moonshot.ai/v1/tokenizers/estimate-token-count", serialize(request, { model, messages }), signal,
        );
        if (response.ok && isRecord(response.payload) && !response.payload.error && isRecord(response.payload.data)) {
          count = response.payload.data.total_tokens;
        }
      } else {
        const response = await post(responsesUrl + "/input_tokens", serialized, signal);
        if (response.ok && isRecord(response.payload)) count = response.payload.input_tokens;
      }
      const usage = readModelUsage(count, 0, undefined);
      if (!usage || (provider !== "openai" && !usage.inputTokens)) {
        throw new Error("The model provider did not report a valid input token count.");
      }
      if (provider === "grok" || provider === "kimi") {
        const estimate = usage.inputTokens + Math.max(Math.ceil(usage.inputTokens / 10), tokenEstimateHeadroom(request));
        if (!Number.isSafeInteger(estimate)) throw new Error("The input token estimate exceeds the supported range.");
        return estimate;
      }
      return usage.inputTokens;
    },
    async generate(request, signal) {
      try {
        const body = serialize(request, {
          ...requestBody(request),
          ...generationOptions(request),
        });
        const response = await post(responsesUrl, body, signal);
        if (!response.ok) return { success: false, error: "PROVIDER_HTTP_ERROR", statusCode: response.status };
        return parseResponse(response.payload, provider, model, pricing);
      } catch (error) {
        return { success: false, error: error instanceof SensitiveModelInputError ? "SENSITIVE_CONTEXT" : "PROVIDER_REQUEST_FAILED" };
      }
    },
  });
}

function tokenEstimateHeadroom(request: ModelRequest) {
  return 256 + 16 * request.input.length + 32 * request.tools.length;
}

export function createGrokProvider(options: ResponsesProviderOptions) {
  return createResponsesProvider("grok", options);
}

export function createKimiProvider(options: ResponsesProviderOptions) {
  return createResponsesProvider("kimi", options);
}

export function createMuseProvider(options: ResponsesProviderOptions) {
  return createResponsesProvider("muse", options);
}

export function createDeepSeekProvider(options: ResponsesProviderOptions) {
  return createResponsesProvider("deepseek", options);
}
