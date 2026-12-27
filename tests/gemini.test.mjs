import assert from "node:assert/strict";
import { test } from "node:test";
import { createGeminiProvider } from "../packages/runtime/dist/index.js";

const model = "gemini-test";
const key = "fixture-gemini-key";
const pricing = { maxInputUsdPerMillion: 0.30, maxOutputUsdPerMillion: 2.50 };
const signal = new AbortController().signal;
const tools = [{
  name: "read", description: "Read a workspace file",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
}];
const input = {
  instructions: "Respect runtime permissions.",
  input: [{ sourceId: "active-task", text: "Read the README." }],
  tools,
  maxOutputTokens: 250,
};
const usageMetadata = {
  promptTokenCount: 90, toolUsePromptTokenCount: 10, cachedContentTokenCount: 60,
  candidatesTokenCount: 12, thoughtsTokenCount: 8, totalTokenCount: 120, serviceTier: "standard",
};
const usage = { inputTokens: 100, outputTokens: 20, cachedInputTokens: 60 };

function provider(fetch) {
  return createGeminiProvider({ apiKey: key, model, pricing, fetch });
}

function reply(parts, finishReason = "STOP", overrides = {}) {
  return { modelVersion: model, usageMetadata, candidates: [{ finishReason, content: { role: "model", parts } }], ...overrides };
}

test("Gemini counts the same wrapped prompt and tools it submits for generation", async () => {
  const calls = [];
  const gemini = provider(async (url, request) => {
    assert.equal(new URL(url).hostname, "generativelanguage.googleapis.com");
    assert.equal(request.headers["x-goog-api-key"], key);
    assert.equal(request.redirect, "error");
    assert.equal(request.signal, signal);
    assert.equal(request.method, "POST");
    assert.doesNotMatch(url, new RegExp(key));
    const body = JSON.parse(request.body);
    calls.push([new URL(url).pathname, body]);
    return calls.length === 1 ? Response.json({ totalTokens: 100 }) : Response.json(reply([
      { thought: true, text: "Hidden reasoning" },
      { text: "Checking the file." },
      { functionCall: { id: "read-1", name: "read", args: { path: "README.md" } }, thoughtSignature: "opaque" },
    ]));
  });
  assert.equal(await gemini.countInputTokens(input, signal), 100);
  assert.deepEqual(await gemini.generate(input, signal), {
    success: true,
    data: { status: "completed", text: "Checking the file.", toolCalls: [{ id: "read-1", name: "read", arguments: { path: "README.md" } }], usage },
  });
  const body = {
    systemInstruction: { parts: [{ text: input.instructions }] },
    contents: [{ role: "user", parts: [{ text: "Read the README." }] }],
    tools: [{ functionDeclarations: [{ name: "read", description: tools[0].description, parametersJsonSchema: tools[0].parameters }] }],
    generationConfig: { candidateCount: 1, maxOutputTokens: 250 },
    store: false,
    serviceTier: "standard",
  };
  assert.deepEqual(calls, [
    ["/v1beta/models/gemini-test:countTokens", { generateContentRequest: { model: "models/gemini-test", ...body } }],
    ["/v1beta/models/gemini-test:generateContent", body],
  ]);
});

test("Gemini allocates distinct local IDs when the API omits them", async () => {
  const gemini = provider(async () => Response.json(reply([{ functionCall: { name: "read" } }])));
  const first = await gemini.generate(input, signal);
  const second = await gemini.generate(input, signal);
  assert.equal(first.success && second.success, true);
  assert.ok(first.data.toolCalls[0].id);
  assert.notEqual(first.data.toolCalls[0].id, second.data.toolCalls[0].id);
  assert.deepEqual(first.data.toolCalls[0].arguments, {});
});

test("Gemini discards tools from truncated, blocked, and unsuccessful replies", async () => {
  const parts = [{ functionCall: { name: "read" } }];
  for (const [finishReason, status] of [["MAX_TOKENS", "incomplete"], ["SAFETY", "refused"]]) {
    const gemini = provider(async () => Response.json(reply(parts, finishReason)));
    const result = await gemini.generate(input, signal);
    assert.equal(result.data.status, status);
    assert.deepEqual(result.data.toolCalls, []);
    assert.deepEqual(result.data.usage, usage);
  }
  const blocked = provider(async () => Response.json({
    modelVersion: model, promptFeedback: { blockReason: "SAFETY" },
    usageMetadata: { promptTokenCount: 90, totalTokenCount: 90 },
  }));
  assert.equal((await blocked.generate(input, signal)).data.status, "refused");
  const malformed = provider(async () => Response.json(reply(parts, "MALFORMED_FUNCTION_CALL")));
  assert.deepEqual(await malformed.generate(input, signal), { success: false, error: "PROVIDER_RESPONSE_FAILED", usage });
});

test("Gemini preserves known usage when rejecting a different model or service tier", async () => {
  for (const overrides of [{ modelVersion: "gemini-different" }, { usageMetadata: { ...usageMetadata, serviceTier: "priority" } }]) {
    const gemini = provider(async () => Response.json(reply([{ text: "Done" }], "STOP", overrides)));
    assert.deepEqual(await gemini.generate(input, signal), { success: false, error: "PROVIDER_BILLING_MISMATCH", usage });
  }
  const invalid = provider(async () => Response.json(reply([{ text: "Done" }], "STOP", {
    usageMetadata: { ...usageMetadata, totalTokenCount: 101 },
  })));
  assert.deepEqual(await invalid.generate(input, signal), { success: false, error: "INVALID_MODEL_RESPONSE" });
  const noOutputUsage = provider(async () => Response.json(reply([{ text: "Done" }], "STOP", {
    usageMetadata: { promptTokenCount: 90, totalTokenCount: 90 },
  })));
  assert.equal((await noOutputUsage.generate(input, signal)).error, "INVALID_MODEL_RESPONSE");
});

test("Gemini blocks key disclosure and sends no request on cancellation", async () => {
  let calls = 0;
  const gemini = provider(async () => { calls++; throw new Error("Unexpected request"); });
  const sensitive = { ...input, input: [{ sourceId: "active-task", text: key }] };
  await assert.rejects(gemini.countInputTokens(sensitive, signal), /Sensitive model input was blocked/);
  assert.deepEqual(await gemini.generate(sensitive, signal), { success: false, error: "SENSITIVE_CONTEXT" });
  const cancelled = AbortSignal.abort();
  await assert.rejects(gemini.countInputTokens(input, cancelled), { name: "AbortError" });
  assert.deepEqual(await gemini.generate(input, cancelled), { success: false, error: "PROVIDER_REQUEST_FAILED" });
  assert.equal(calls, 0);
});
