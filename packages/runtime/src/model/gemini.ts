import { randomUUID } from "node:crypto";
import { containsCredential } from "../sensitive-data.js";
import type { ModelPricing, ModelProvider, ModelProviderResult, ModelRequest, ModelToolCall } from "./provider.js";
import { hasSensitiveModelInput, isRecord, readModelUsage, SensitiveModelInputError } from "./provider.js";

export interface GeminiProviderOptions {
  readonly apiKey: string;
  readonly model: string;
  readonly pricing?: ModelPricing;
  readonly fetch?: typeof globalThis.fetch;
}

const safetyStops = new Set(["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "MODEL_ARMOR"]);
const standardTiers = new Set<unknown>([undefined, "unspecified", "standard"]);
const reportFormat = {
  responseMimeType: "application/json",
  responseJsonSchema: {
    type: "object",
    properties: { report: { type: "string", description: "Final findings, changes and outstanding issues." } },
    required: ["report"],
    additionalProperties: false,
  },
};

function requiresReport(request: ModelRequest) {
  return !request.tools.length && !!request.toolCallHistory?.length;
}

interface GeminiToolTurn {
  readonly parts: readonly Record<string, unknown>[];
  readonly wireIds: readonly (string | undefined)[];
}

function geminiContents(request: ModelRequest, toolTurns: WeakMap<readonly ModelToolCall[], GeminiToolTurn>) {
  if (requiresReport(request)) {
    return [{ role: "user", parts: request.input.map(part => ({ text: part.text })) }];
  }
  const responses = new Map<string, { toolId: unknown; response: unknown; part: ModelRequest["input"][number] }>();
  for (const part of request.input) {
    if (part.kind !== "tool-result") continue;
    const output: unknown = JSON.parse(part.text);
    if (isRecord(output) && typeof output.callId === "string") {
      const response = output.outputOmitted === true ? { outputOmitted: true } : output.result;
      responses.set(output.callId, { toolId: output.toolId, response, part });
    }
  }
  const native = new Set<ModelRequest["input"][number]>();
  const exchanges: { role: "model" | "user"; parts: readonly Record<string, unknown>[] }[] = [];
  for (const calls of request.toolCallHistory ?? []) {
    const turn = toolTurns.get(calls);
    if (!turn) continue;
    const outputs = calls.map(call => responses.get(call.id));
    if (!outputs.every((output, index) => output?.toolId === calls[index]!.name && isRecord(output.response))) continue;
    if (containsCredential(JSON.stringify(turn.parts))) throw new SensitiveModelInputError();
    exchanges.push({ role: "model", parts: turn.parts }, {
      role: "user",
      parts: calls.map((call, index) => {
        const output = outputs[index]!;
        const id = turn.wireIds[index];
        native.add(output.part);
        return { functionResponse: { name: call.name, response: output.response, ...(id !== undefined && { id }) } };
      }),
    });
  }
  const text = request.input.filter(part => !native.has(part)).map(part => ({ text: part.text }));
  return [{ role: "user", parts: text }, ...exchanges];
}

function sumTokens(required: unknown, optional: unknown): number | undefined {
  const base = readModelUsage(required, optional === undefined ? 0 : optional, undefined);
  if (!base) return undefined;
  const total = base.inputTokens + base.outputTokens;
  return Number.isSafeInteger(total) ? total : undefined;
}

function parseGeminiResponse(
  body: unknown, toolTurns: WeakMap<readonly ModelToolCall[], GeminiToolTurn>, pricedModel?: string,
): ModelProviderResult {
  if (!isRecord(body)) return { success: false, error: "INVALID_MODEL_RESPONSE" };
  const raw = isRecord(body.usageMetadata) ? body.usageMetadata : undefined;
  const inputTokens = sumTokens(raw?.promptTokenCount, raw?.toolUsePromptTokenCount);
  const outputTokens = sumTokens(raw?.candidatesTokenCount === undefined ? 0 : raw.candidatesTokenCount, raw?.thoughtsTokenCount);
  const accounted = readModelUsage(inputTokens, outputTokens, raw?.cachedContentTokenCount);
  const usage = accounted && (raw?.totalTokenCount === undefined ||
    raw.totalTokenCount === accounted.inputTokens + accounted.outputTokens) ? accounted : undefined;
  const invalid = { success: false, error: "INVALID_MODEL_RESPONSE", ...(usage && { usage }) } as const;
  if (pricedModel !== undefined && (raw || body.modelVersion !== undefined) &&
      (body.modelVersion !== pricedModel || !standardTiers.has(raw?.serviceTier))) {
    return { success: false, error: "PROVIDER_BILLING_MISMATCH", ...(usage && { usage }) };
  }
  if (!usage) return invalid;
  const blocked = isRecord(body.promptFeedback) && typeof body.promptFeedback.blockReason === "string" &&
    body.promptFeedback.blockReason !== "BLOCK_REASON_UNSPECIFIED";
  if (blocked) return { success: true, data: { status: "refused", text: "", toolCalls: [], usage } };
  if (!Array.isArray(body.candidates) || body.candidates.length !== 1) return invalid;
  const candidate: unknown = body.candidates[0];
  if (!isRecord(candidate) || typeof candidate.finishReason !== "string") return invalid;
  const { finishReason } = candidate;
  if (safetyStops.has(finishReason)) {
    return { success: true, data: { status: "refused", text: "", toolCalls: [], usage } };
  }
  if (finishReason === "MAX_TOKENS" || finishReason === "CONTINUATION") {
    return { success: true, data: {
      status: "incomplete", incompleteReason: finishReason === "MAX_TOKENS" ? "output_limit" : "unknown",
      text: "", toolCalls: [], usage,
    } };
  }
  if (finishReason !== "STOP") return { success: false, error: "PROVIDER_RESPONSE_FAILED", usage };
  if (!isRecord(candidate.content) || !Array.isArray(candidate.content.parts)) return invalid;

  const text: string[] = [];
  const toolCalls: ModelToolCall[] = [];
  const parts: Record<string, unknown>[] = [];
  const wireIds: (string | undefined)[] = [];
  const ids = new Set<string>();
  for (const part of candidate.content.parts) {
    if (!isRecord(part)) return invalid;
    parts.push(part);
    if (part.thought === true) continue;
    if (typeof part.text === "string" && part.functionCall === undefined) {
      text.push(part.text);
      continue;
    }
    if (!isRecord(part.functionCall) || part.text !== undefined) return invalid;
    const { name, id, args = {} } = part.functionCall;
    if (typeof name !== "string" || !name.trim() ||
        (id !== undefined && (typeof id !== "string" || !id.trim() || ids.has(id))) || !isRecord(args)) return invalid;
    if (id !== undefined) ids.add(id);
    wireIds.push(id);
    toolCalls.push({ id: id ?? randomUUID(), name, arguments: args });
  }
  if (!usage.outputTokens || (!toolCalls.length && !text.some(part => part.trim()))) return invalid;
  if (toolCalls.length) toolTurns.set(toolCalls, { parts: structuredClone(parts), wireIds });
  return { success: true, data: { status: "completed", text: text.join(""), toolCalls, usage } };
}

export function createGeminiProvider(options: GeminiProviderOptions): ModelProvider {
  const { apiKey, model, fetch: transport = globalThis.fetch } = options;
  if (typeof apiKey !== "string" || !apiKey.trim() || typeof model !== "string" ||
      !/^gemini-[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(model) || model.includes(apiKey)) {
    throw new TypeError("Gemini requires an API key and a valid model ID.");
  }
  const pricing = options.pricing && Object.freeze({ ...options.pricing });
  const modelPath = "models/" + model;
  const endpoint = "https://generativelanguage.googleapis.com/v1beta/" + modelPath;
  const encodedKey = JSON.stringify(apiKey).slice(1, -1);
  const toolTurns = new WeakMap<readonly ModelToolCall[], GeminiToolTurn>();
  const content = (request: ModelRequest) => {
    return {
      systemInstruction: { parts: [{ text: request.instructions }] },
      contents: geminiContents(request, toolTurns),
      ...(request.tools.length && { tools: [{
        functionDeclarations: request.tools.map(({ name, description, parameters }) => ({
          name, description, parametersJsonSchema: parameters,
        })),
      }] }),
      generationConfig: {
        candidateCount: 1, maxOutputTokens: request.maxOutputTokens,
        ...(requiresReport(request) && reportFormat),
      },
      store: false,
      ...(pricing && { serviceTier: "standard" }),
    };
  };

  async function post(operation: "countTokens" | "generateContent", request: ModelRequest, body: object, signal: AbortSignal) {
    signal.throwIfAborted();
    const payload = JSON.stringify(body);
    if (hasSensitiveModelInput(request) || payload.includes(encodedKey)) throw new SensitiveModelInputError();
    const response = await transport(endpoint + ":" + operation, {
      method: "POST",
      headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
      body: payload,
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { status: response.status, ok: false } as const;
    }
    const data: unknown = await response.json().catch(() => undefined);
    signal.throwIfAborted();
    return { data, ok: true } as const;
  }

  return Object.freeze<ModelProvider>({
    ...(pricing && { pricing }),
    async countInputTokens(request, signal) {
      const body = { generateContentRequest: { model: modelPath, ...content(request) } };
      const reply = await post("countTokens", request, body, signal);
      const count = reply.ok && isRecord(reply.data) ? reply.data.totalTokens : undefined;
      const usage = readModelUsage(count, 0, undefined);
      if (!usage) throw new Error("Gemini did not report a valid input token count.");
      return usage.inputTokens;
    },
    async generate(request, signal) {
      try {
        const reply = await post("generateContent", request, content(request), signal);
        if (!reply.ok) return { success: false, error: "PROVIDER_HTTP_ERROR", statusCode: reply.status };
        const result = parseGeminiResponse(reply.data, toolTurns, pricing ? model : undefined);
        if (!requiresReport(request) || !result.success || result.data.status !== "completed") return result;
        const invalid = { success: false, error: "INVALID_MODEL_RESPONSE", usage: result.data.usage } as const;
        if (result.data.toolCalls.length) return invalid;
        let report: unknown;
        try {
          report = JSON.parse(result.data.text);
        } catch {
          return invalid;
        }
        if (!isRecord(report) || typeof report.report !== "string" || !report.report.trim()) return invalid;
        return { success: true, data: { ...result.data, text: report.report } };
      } catch (error) {
        return { success: false, error: error instanceof SensitiveModelInputError ? "SENSITIVE_CONTEXT" : "PROVIDER_REQUEST_FAILED" };
      }
    },
  });
}
