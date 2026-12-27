import assert from "node:assert/strict";
import { test } from "node:test";
import { loadHarness } from "../packages/registry/dist/index.js";
import { createContextCompactTool, createOpenAIProvider, createSession, createToolExecutor, runModelTurn } from "../packages/runtime/dist/index.js";

const { data: coding } = await loadHarness("registry", "harness/coding");
const usage = { inputTokens: 1000, outputTokens: 30, cachedInputTokens: 800 };
const wireUsage = { input_tokens: 1000, output_tokens: 30, input_tokens_details: { cached_tokens: 800 } };
const request = {
  instructions: "Respect runtime permissions.",
  input: [{ sourceId: "active-task", text: "Read the README." }],
  tools: [{ name: "read", description: "Read a file", parameters: {
    type: "object", properties: { path: { type: "string" }, limit: { type: "integer" } },
    required: ["path"], additionalProperties: false,
  } }],
  maxOutputTokens: 400,
  promptCacheKey: "session-cache",
};
const textItem = { type: "message", role: "assistant", content: [{ type: "output_text", text: "Here is the result." }] };
const callItem = { type: "function_call", call_id: "call_read", id: "fc_item", name: "read", arguments: '{"path":"README.md"}' };
const pricing = { maxInputUsdPerMillion: 1, maxOutputUsdPerMillion: 2 };
const billing = { model: "fixture-model", service_tier: "default" };

function openAI(transport) {
  return createOpenAIProvider({ apiKey: "test-key", model: "fixture-model", pricing, fetch: transport });
}

function withQuote(generate, countInputTokens = async () => usage.inputTokens) {
  return { pricing, countInputTokens, generate };
}

function setup(configure = () => {}) {
  const harness = structuredClone(coding);
  configure(harness);
  const { data: session } = createSession(harness, "implement", {
    capabilities: new Set([...harness.manifest.requires.capabilities, "prompt-caching"]),
    isReadOnlyTool: () => true,
    contextCatalog: [{
      sourceId: "project-instructions", origin: "AGENTS.md", load: async () => "Keep changes focused.",
    }],
  });
  const handlers = new Map([
    ["context_compact", createContextCompactTool(session)],
    ["read", () => ({ actions: [], summary: "Read test fixture", run: async () => "fixture" })],
  ]);
  return { session, handlers, executor: createToolExecutor(session, handlers) };
}

test("the Responses adapter sends the correct wire request and preserves text, call IDs, and actual usage", async () => {
  const signal = new AbortController().signal;
  const provider = openAI(async (url, init) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    assert.equal(init.redirect, "error");
    assert.equal(init.method, "POST");
    assert.equal(init.signal, signal);
    assert.equal(init.headers.Authorization, "Bearer test-key");
    assert.deepEqual(JSON.parse(init.body), {
      model: "fixture-model", instructions: request.instructions,
      input: [{ role: "user", content: request.input[0].text }],
      tools: [{ ...request.tools[0], type: "function", strict: false }],
      max_output_tokens: 400, parallel_tool_calls: false, store: false, service_tier: "default", prompt_cache_key: "session-cache",
    });
    return Response.json({ ...billing, status: "completed", output: [{ type: "reasoning" }, textItem, callItem], usage: wireUsage });
  });
  assert.deepEqual(await provider.generate(request, signal), {
    success: true, data: {
      status: "completed", text: "Here is the result.", usage,
      toolCalls: [{ id: "call_read", name: "read", arguments: { path: "README.md" } }],
    },
  });
});

test("the adapter keeps incomplete and refused replies from exposing actions and preserves known usage on malformed replies", async () => {
  const signal = new AbortController().signal;
  const generate = body => openAI(async () => Response.json({ ...billing, ...body })).generate(request, signal);
  const truncated = { ...callItem, arguments: '{"path":' };
  assert.deepEqual(await generate({
    status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [textItem, truncated], usage: wireUsage,
  }), {
    success: true, data: { status: "incomplete", incompleteReason: "output_limit", text: "Here is the result.", toolCalls: [], usage },
  });
  assert.deepEqual(await generate({
    status: "incomplete", incomplete_details: { reason: "content_filter" }, output: [truncated], usage: wireUsage,
  }), {
    success: true, data: { status: "incomplete", incompleteReason: "content_filter", text: "", toolCalls: [], usage },
  });
  const refusal = { ...textItem, content: [{ type: "refusal", refusal: "Unable to comply." }] };
  assert.deepEqual(await generate({ status: "completed", output: [callItem, refusal], usage: wireUsage }), {
    success: true, data: { status: "refused", text: "Unable to comply.", toolCalls: [], usage },
  });
  for (const output of [[truncated], [callItem, callItem], [{ type: "unknown" }]]) {
    assert.deepEqual(await generate({ status: "completed", output, usage: wireUsage }), {
      success: false, error: "INVALID_MODEL_RESPONSE", usage,
    });
  }
  assert.equal((await generate({ status: "completed", output: [textItem] })).error, "INVALID_MODEL_RESPONSE");
  assert.deepEqual(await generate({ status: "failed", usage: wireUsage }), {
    success: false, error: "PROVIDER_RESPONSE_FAILED", usage,
  });
  const rejected = openAI(async () => new Response("provider error detail", { status: 429 }));
  assert.deepEqual(await rejected.generate(request, signal), { success: false, error: "PROVIDER_HTTP_ERROR", statusCode: 429 });
});

test("a single runtime turn assembles context and records provider-reported usage without executing calls", async () => {
  const { session, executor } = setup();
  const input = {
    task: "Summarize the AGENTS.md instructions.",
    history: ["Decision: keep changes focused.\n" + " detail".repeat(2100), "A", "B", "C", "D"]
      .map(text => ({ role: "user", sourceId: "session-history", text })),
  };
  let quoteBody;
  const provider = openAI(async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.endsWith("/input_tokens")) {
      quoteBody = body;
      return Response.json({ input_tokens: usage.inputTokens });
    }
    const { max_output_tokens, prompt_cache_key, store, service_tier, ...shared } = body;
    assert.deepEqual(shared, quoteBody);
    assert.equal(max_output_tokens, session.harness.context.reservedOutputTokens);
    assert.equal(store, false);
    assert.equal(service_tier, "default");
    assert.match(body.instructions, /Guardrails/);
    assert.equal(body.input.at(-1).content, input.task);
    assert.ok(body.input.some(item => item.content.includes("Keep changes focused.")));
    assert.ok(body.input.every(item => item.role === "user"));
    assert.deepEqual(body.tools.map(tool => tool.name), ["context_compact"]);
    assert.match(prompt_cache_key, /^[a-f0-9]{64}$/);
    assert.ok(session.context.usage.reservedInputTokens > 0);
    return Response.json({
      ...billing,
      status: "completed",
      output: [{ ...callItem, name: "context_compact", arguments: "{}" }],
      usage: wireUsage,
    });
  });
  const result = await runModelTurn(session, executor, provider, input);
  assert.equal(result.success, true);
  assert.deepEqual(result.data.toolCalls, [{ id: "call_read", name: "context_compact", arguments: {} }]);
  assert.equal(result.summaries[0].candidates[0].content, "Decision: keep changes focused.");
  assert.equal(session.usage.toolCalls, 0);
  assert.equal(session.context.usage.inputTokens, usage.inputTokens);
  assert.equal(session.context.usage.outputTokens, usage.outputTokens);
  assert.equal(session.context.usage.cachedInputTokens, usage.cachedInputTokens);
  assert.equal(session.context.usage.reservedInputTokens, 0);
});

test("unavailable and stale tool calls are withheld and their reported usage still counts", async () => {
  const { session, executor, handlers } = setup();
  for (const [name, clear, expected] of [
    ["hidden_tool", false, "INVALID_MODEL_RESPONSE"], ["context_compact", true, "INVALID_TOOL_SOURCE"],
  ]) {
    const provider = withQuote(async () => {
      if (clear) handlers.clear();
      return { success: true, data: { status: "completed", text: "", usage, toolCalls: [{ id: "call", name, arguments: {} }] } };
    });
    assert.equal((await runModelTurn(session, executor, provider, { task: "Check the project" })).error, expected);
  }
  assert.equal(session.context.usage.inputTokens, 2 * usage.inputTokens);
  assert.equal(session.context.usage.reservedInputTokens, 0);
  assert.equal(session.usage.toolCalls, 0);
});

test("a malformed or failed request releases the budget and an outbound attempt consumes a model turn", async () => {
  const { session, executor } = setup(harness => { harness.guardrails.resources.maxTurns = 1; });
  let sent = 0;
  const provider = withQuote(async () => { sent++; throw Error("transport detail"); });
  assert.equal((await runModelTurn(session, executor, provider, { task: " " })).error, "INVALID_CONTEXT");
  assert.equal((await runModelTurn(session, executor, provider, { task: "Check the project" })).error, "PROVIDER_REQUEST_FAILED");
  assert.equal((await runModelTurn(session, executor, provider, { task: "Check the project" })).error, "TURN_LIMIT");
  assert.equal(sent, 1);
  assert.equal(session.context.usage.reservedInputTokens, 0);
  assert.equal(session.context.usage.inputTokens, 0);
});

test("cancellation reaches the provider and releases the reservation without exposing late results", async () => {
  const { session, executor } = setup();
  let started;
  const waiting = new Promise(resolve => { started = resolve; });
  let signal;
  const provider = withQuote(async (_request, abortSignal) => {
    signal = abortSignal;
    started();
    return new Promise(() => {});
  });
  const pending = runModelTurn(session, executor, provider, { task: "Check the project" });
  await waiting;
  assert.equal((await runModelTurn(session, executor, provider, { task: "Another turn" })).error, "TASK_BUSY");
  assert.equal((await executor("read", { path: "test.txt" })).error, "TASK_BUSY");
  session.task.cancel();
  assert.equal((await pending).error, "TASK_CANCELLED");
  assert.equal(signal.aborted, true);
  assert.equal(session.context.usage.reservedInputTokens, 0);
  assert.equal(session.context.usage.unconfirmedInputTokens, usage.inputTokens);
  assert.equal(session.context.usage.unconfirmedOutputTokens, session.harness.context.reservedOutputTokens);
});

test("a turn that overruns its output allowance still settles usage and returns a budget error", async () => {
  const { session, executor } = setup();
  const provider = withQuote(async request => {
    return { success: true, data: {
      status: "completed", text: "Over budget", toolCalls: [],
      usage: { inputTokens: usage.inputTokens, outputTokens: request.maxOutputTokens + 1 },
    } };
  });
  assert.equal((await runModelTurn(session, executor, provider, { task: "Check the project" })).error, "OUTPUT_LIMIT");
  assert.equal(session.context.usage.outputTokens, session.harness.context.reservedOutputTokens + 1);
  assert.equal(session.context.usage.reservedOutputTokens, 0);
});

test("invalid cached usage preserves billable token totals across adapter and runtime", async () => {
  const { session, executor } = setup();
  const provider = openAI(async url => url.endsWith("/input_tokens") ? Response.json({ input_tokens: 1000 }) : Response.json({
    ...billing, status: "completed", output: [textItem], usage: { ...wireUsage, input_tokens_details: { cached_tokens: 1001 } },
  }));
  const result = await runModelTurn(session, executor, provider, { task: "Read the project" });
  assert.equal(result.success, true);
  assert.deepEqual(result.data.usage, { inputTokens: 1000, outputTokens: 30 });
  assert.equal(session.context.usage.inputTokens, 1000);
  assert.equal(session.context.usage.outputTokens, 30);
  assert.equal(session.context.usage.cachedInputTokens, 0);
  assert.equal(session.context.usage.cacheReportedInputTokens, 0);
});

test("zero budget blocks every provider call and a capped session requires provider pricing and a token count", async () => {
  const zero = setup(harness => { harness.guardrails.resources.maxCostUsd = 0; });
  const ordinary = setup();
  let contacted = 0;
  async function unexpected() { contacted++; throw Error("Unexpected request"); }
  const input = { task: "Read the project" };
  assert.equal((await runModelTurn(zero.session, zero.executor, withQuote(unexpected, unexpected), input)).error, "COST_LIMIT");
  assert.equal((await runModelTurn(ordinary.session, ordinary.executor, { generate: unexpected }, input)).error, "MODEL_COST_UNAVAILABLE");
  assert.equal(contacted, 0);
  assert.equal(ordinary.session.context.usage.reservedInputTokens, 0);
});

test("exact input costing blocks an unaffordable turn and later turns include the prior charge", async () => {
  const { session, executor } = setup(harness => {
    harness.context.reservedOutputTokens = 100;
    harness.guardrails.resources.maxCostUsd = 0.0015;
  });
  const input = { task: "Read the project" };
  let quoted = 1500;
  let generated = 0;
  const provider = withQuote(async () => {
    generated++;
    return { success: true, data: { status: "completed", text: "Done", toolCalls: [], usage } };
  }, async () => quoted);
  assert.equal((await runModelTurn(session, executor, provider, input)).error, "COST_LIMIT");
  assert.equal(generated, 0);
  quoted = 1000;
  assert.equal((await runModelTurn(session, executor, provider, input)).success, true);
  quoted = 400;
  assert.equal((await runModelTurn(session, executor, provider, input)).error, "COST_LIMIT");
  assert.equal(generated, 1);
});

test("an uncertain billed attempt keeps its cost reservation and an unavailable quote consumes no budget", async () => {
  const { session, executor } = setup(harness => {
    harness.context.reservedOutputTokens = 100;
    harness.guardrails.resources.maxCostUsd = 0.0015;
  });
  let generated = 0;
  let quoted;
  const provider = withQuote(async () => { generated++; throw Error("Connection dropped after dispatch"); }, async () => quoted);
  const input = { task: "Read the project" };
  assert.equal((await runModelTurn(session, executor, provider, input)).error, "MODEL_COST_UNAVAILABLE");
  assert.equal(session.context.usage.unconfirmedInputTokens, 0);
  assert.equal(session.context.usage.unconfirmedOutputTokens, 0);
  quoted = 1000;
  assert.equal((await runModelTurn(session, executor, provider, input)).error, "PROVIDER_REQUEST_FAILED");
  assert.equal((await runModelTurn(session, executor, provider, input)).error, "COST_LIMIT");
  assert.equal(generated, 1);
  assert.equal(session.context.usage.reservedInputTokens, 0);
  assert.equal(session.context.usage.unconfirmedInputTokens, 1000);
  assert.equal(session.context.usage.unconfirmedOutputTokens, 100);
});

test("the model lock covers the input count and allows tools again once the turn ends", async () => {
  const { session, executor } = setup();
  let startQuote;
  let finishQuote;
  const started = new Promise(resolve => { startQuote = resolve; });
  const quote = new Promise(resolve => { finishQuote = resolve; });
  const provider = withQuote(async () => ({ success: true, data: {
    status: "completed", text: "Done", toolCalls: [], usage,
  } }), async () => { startQuote(); return quote; });
  const pending = runModelTurn(session, executor, provider, { task: "Read the project" });
  await started;
  assert.equal((await executor("read", {})).error, "TASK_BUSY");
  finishQuote(usage.inputTokens);
  assert.equal((await pending).success, true);
  assert.equal((await executor("read", {})).data, "fixture");
});

test("unexpected provider usage is still charged and stops further turns when it breaches the cost cap", async () => {
  const { session, executor } = setup(harness => {
    harness.context.reservedOutputTokens = 100;
    harness.guardrails.resources.maxCostUsd = 0.0015;
  });
  let generated = 0;
  const provider = withQuote(async () => {
    generated++;
    return { success: true, data: {
      status: "completed", text: "Done", toolCalls: [],
      usage: { inputTokens: 1600, outputTokens: 20 },
    } };
  });
  const input = { task: "Read the project" };
  assert.equal((await runModelTurn(session, executor, provider, input)).error, "COST_LIMIT");
  assert.equal((await runModelTurn(session, executor, provider, input)).error, "COST_LIMIT");
  assert.equal(session.context.usage.inputTokens, 1600);
  assert.equal(session.context.usage.outputTokens, 20);
  assert.equal(generated, 1);
});

test("an unmetered dispatch retains counted input and the output allowance so retries cannot spend them again", async () => {
  const { session, executor } = setup(harness => { harness.guardrails.resources.maxInputTokens = 1800; });
  let attempts = 0;
  const provider = withQuote(async () => {
    attempts++;
    return { success: false, error: "PROVIDER_REQUEST_FAILED" };
  }, async () => 1100);
  const input = { task: "Read the project" };
  assert.equal((await runModelTurn(session, executor, provider, input)).error, "PROVIDER_REQUEST_FAILED");
  const reserved = session.context.usage;
  assert.equal(reserved.inputTokens, 0);
  assert.equal(reserved.outputTokens, 0);
  assert.equal(reserved.unconfirmedInputTokens, 1100);
  assert.equal(reserved.unconfirmedOutputTokens, session.harness.context.reservedOutputTokens);
  assert.equal(reserved.remainingInputTokens, 700);
  assert.equal((await runModelTurn(session, executor, provider, input)).error, "INPUT_LIMIT");
  assert.equal(attempts, 1);
});

test("an uncapped dispatch without a provider count keeps its full allowed input and output reservation", async () => {
  const { session, executor } = setup(harness => {
    delete harness.guardrails.resources.maxCostUsd;
    harness.guardrails.resources.maxInputTokens = 1800;
  });
  let attempts = 0;
  const provider = { async generate() { attempts++; return { success: false, error: "PROVIDER_REQUEST_FAILED" }; } };
  const input = { task: "Read the project" };
  assert.equal((await runModelTurn(session, executor, provider, input)).error, "PROVIDER_REQUEST_FAILED");
  assert.equal(session.context.usage.unconfirmedInputTokens, 1800);
  assert.equal((await runModelTurn(session, executor, provider, input)).error, "INPUT_LIMIT");
  assert.equal(attempts, 1);
});

test("the priced adapter rejects a different or missing returned billing identity while preserving real usage", async () => {
  const signal = new AbortController().signal;
  for (const identity of [
    { ...billing, model: "another-model" }, { ...billing, service_tier: "priority" },
    { model: billing.model }, { service_tier: billing.service_tier },
  ]) {
    const provider = openAI(async () => Response.json({
      ...identity, status: "completed", output: [callItem], usage: wireUsage,
    }));
    assert.deepEqual(await provider.generate(request, signal), {
      success: false, error: "PROVIDER_BILLING_MISMATCH", usage,
    });
  }
});

test("a billing mismatch accounts for known usage and prevents further generation in the same task", async () => {
  const { session, executor } = setup();
  let requests = 0;
  const provider = openAI(async url => {
    requests++;
    return url.endsWith("/input_tokens") ? Response.json({ input_tokens: 1000 }) : Response.json({
      ...billing, service_tier: "priority", status: "completed", output: [textItem], usage: wireUsage,
    });
  });
  const input = { task: "Read the project" };
  const result = await runModelTurn(session, executor, provider, input);
  assert.deepEqual(result, { success: false, error: "PROVIDER_BILLING_MISMATCH", usage });
  assert.equal(session.context.usage.inputTokens, usage.inputTokens);
  assert.equal(session.context.usage.unconfirmedInputTokens, 0);
  assert.equal(session.context.usage.cachedInputTokens, usage.cachedInputTokens);
  assert.equal((await runModelTurn(session, executor, provider, input)).error, "PROVIDER_BILLING_MISMATCH");
  assert.equal(requests, 2);
});

test("credential-shaped context never reaches the provider, including when local context filtering is disabled", async () => {
  const { session, executor } = setup(harness => {
    harness.context.integrity.filterSensitiveData = false;
  });
  const credentials = [
    "AIza" + "x".repeat(35),
    "gh" + "p_" + "x".repeat(36),
    "sk" + "-proj-" + "x".repeat(36),
    "postgres://" + "test:dummy-password@fixture.invalid/database",
  ];
  let contacted = 0;
  const provider = withQuote(async () => { contacted++; throw Error("Unexpected generation"); }, async () => {
    contacted++;
    return usage.inputTokens;
  });
  for (const token of credentials) {
    const { error } = await runModelTurn(session, executor, provider, {
      task: "Review this input",
      history: [{ role: "user", sourceId: "session-history", text: "Reference\n" + token }],
    });
    assert.equal(error, "SENSITIVE_CONTEXT");
  }
  assert.equal(contacted, 0);
  assert.equal(session.context.usage.reservedInputTokens, 0);
  assert.equal(session.context.usage.unconfirmedInputTokens, 0);
});

test("the OpenAI adapter blocks its own configured key in request data and blocks credentials in tool schemas", async () => {
  const signal = new AbortController().signal;
  const apiKey = "synthetic" + "-adapter-credential";
  let contacted = 0;
  const provider = createOpenAIProvider({
    model: "fixture-model", apiKey,
    fetch: async () => { contacted++; throw Error("Unexpected provider request"); },
  });
  const contaminated = [
    { ...request, input: [{ sourceId: "active-task", text: `Check this reference: ${apiKey}` }] },
    { ...request, tools: [{ ...request.tools[0], description: "AIza" + "x".repeat(35) }] },
  ];
  for (const input of contaminated) {
    await assert.rejects(() => provider.countInputTokens(input, signal), /^Error: Sensitive model input was blocked\.$/);
    assert.deepEqual(await provider.generate(input, signal), { success: false, error: "SENSITIVE_CONTEXT" });
  }
  assert.equal(contacted, 0);
});
