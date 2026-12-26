import assert from "node:assert/strict";
import { test } from "node:test";
import { loadHarness } from "../packages/registry/dist/index.js";
import { createContextCompactTool, createSession, createToolExecutor } from "../packages/runtime/dist/index.js";

const loaded = await loadHarness("registry", "harness/coding");
assert.equal(loaded.success, true);

function setup({ supported = true, declared = true, mode = "implement", tools = true, configure = () => {} } = {}) {
  const harness = structuredClone(loaded.data);
  if (!declared) harness.manifest.requires.optionalCapabilities = [];
  configure(harness);
  const capabilities = new Set(harness.manifest.requires.capabilities);
  if (supported) capabilities.add("prompt-caching");
  const created = createSession(harness, mode, { capabilities, isReadOnlyTool: () => true });
  assert.equal(created.success, true);
  const { data: session } = created;
  const handlers = new Map([["context_compact", createContextCompactTool(session)]]);
  const run = createToolExecutor(session, handlers);
  function parts(input = { task: "Check the export" }) {
    const system = session.assembleSystemInstructions();
    assert.equal(system.success, true);
    const batch = session.context.inject(input);
    assert.equal(batch.success, true);
    if (!tools) return [system.data, ...batch.parts];
    const definitions = run.assembleToolDefinitions();
    assert.equal(definitions.success, true);
    return [system.data, definitions.data, ...batch.parts];
  }
  return { session, handlers, parts };
}

test("caching is negotiated with the runtime host and the loaded harness", () => {
  for (const options of [{ supported: false }, { declared: false }]) {
    const { session, parts } = setup(options);
    const plan = session.context.reserve(parts());
    assert.equal(plan.success, true);
    assert.equal(Object.hasOwn(plan, "promptCache"), false);
    plan.settle({ inputTokens: plan.inputTokens, outputTokens: 1 });
  }
  const required = setup({ declared: false, configure(harness) {
    harness.manifest.requires.capabilities.push("prompt-caching");
  } });
  const plan = required.session.context.reserve(required.parts());
  assert.ok(plan.promptCache);
  plan.release();
});

test("a stable prefix survives changes in task, references, history, framing, and compaction", async () => {
  const { session, parts } = setup();
  const first = session.context.reserve(parts(), 5);
  assert.equal(first.success, true);
  assert.equal(first.promptCache.partCount, 2);
  assert.equal(first.promptCache.estimatedTokens, first.parts[0].tokens + first.parts[1].tokens);
  assert.deepEqual(first.parts.slice(0, first.promptCache.partCount).map(part => part.sourceId),
    ["system-instructions", "tool-definitions"]);
  assert.ok(Object.isFrozen(first.promptCache));
  first.release();

  const second = await session.context.compact(parts({
    task: "Review a different export",
    references: [{ sourceId: "project-instructions", origin: "AGENTS.md", text: "Use pnpm." }],
    history: ["Objective: verify the export.\n" + " detail".repeat(1200), "One", "Two", "Three", "Four"].map(text => ({
      sourceId: "session-history", role: "user", text,
    })),
  }), { framingTokens: 11 });
  assert.equal(second.success, true);
  assert.ok(second.compactedTokens > 0);
  assert.deepEqual(second.promptCache, first.promptCache);
  assert.ok(second.parts.some(part => part.sourceId === "project-instructions"));
  assert.equal(second.inputTokens, 11 + second.parts.reduce((total, part) => total + part.tokens, 0));
  second.release();
});

test("the prefix can consist of just the validated system instructions", () => {
  const { session, parts } = setup({
    tools: false,
    configure(harness) { harness.context.sources = harness.context.sources.filter(source => source.layer !== "tools"); },
  });
  const plan = session.context.reserve(parts());
  assert.equal(plan.success, true);
  assert.equal(plan.promptCache.partCount, 1);
  assert.equal(plan.promptCache.estimatedTokens, plan.parts[0].tokens);
  plan.release();
});

test("different sessions with identical prompt bytes use different cache keys", () => {
  const first = setup();
  const second = setup();
  const a = first.session.context.reserve(first.parts());
  const b = second.session.context.reserve(second.parts());
  assert.deepEqual(a.parts, b.parts);
  assert.notEqual(a.promptCache.key, b.promptCache.key);
  a.release();
  b.release();
});

test("changes to tool definitions and guardrails invalidate the cached prefix while stale receipts still fail", () => {
  const { session, handlers, parts } = setup();
  const originalParts = parts();
  const initial = session.context.reserve(originalParts);
  assert.equal(JSON.parse(initial.parts[1].text)[0].name, "context_compact");
  initial.release();

  handlers.set("context_compact", createContextCompactTool(session));
  assert.equal(session.context.reserve(originalParts).error, "INVALID_TOOL_SOURCE");
  const sameDefinitions = session.context.reserve(parts());
  assert.equal(sameDefinitions.promptCache.key, initial.promptCache.key);
  sameDefinitions.release();

  handlers.clear();
  const noTools = session.context.reserve(parts());
  assert.deepEqual(JSON.parse(noTools.parts[1].text), []);
  assert.notEqual(noTools.promptCache.key, initial.promptCache.key);
  noTools.release();

  const staleSystem = parts();
  session.harness.guardrails.resources.maxToolCalls--;
  assert.equal(session.context.reserve(staleSystem).error, "INVALID_SYSTEM_SOURCE");
  const newPolicy = session.context.reserve(parts());
  assert.notEqual(newPolicy.promptCache.key, noTools.promptCache.key);
  newPolicy.release();
});

test("only provider-reported cache usage is counted and total input still uses the budget", () => {
  const { session, parts } = setup();
  const maxInput = session.context.usage.remainingInputTokens;
  const cold = session.context.reserve(parts());
  const reported = cold.promptCache.estimatedTokens;
  cold.settle({ inputTokens: cold.inputTokens, outputTokens: 1, cachedInputTokens: 0 });
  const warm = session.context.reserve(parts({ task: "Follow up" }));
  assert.equal(warm.promptCache.key, cold.promptCache.key);
  assert.equal(session.context.usage.reservedInputTokens, warm.inputTokens);
  for (const invalid of [-1, NaN, 1.5, warm.inputTokens + 1]) {
    assert.throws(() => warm.settle({ inputTokens: warm.inputTokens, outputTokens: 1, cachedInputTokens: invalid }), RangeError);
    assert.equal(session.context.usage.reservedInputTokens, warm.inputTokens);
    assert.equal(session.context.usage.cachedInputTokens, 0);
  }
  warm.settle({ inputTokens: warm.inputTokens, outputTokens: 1, cachedInputTokens: reported });
  const unreported = session.context.reserve(parts());
  unreported.settle({ inputTokens: unreported.inputTokens, outputTokens: 1 });
  const cancelled = session.context.reserve(parts());
  cancelled.release();
  const usage = session.context.usage;
  assert.equal(usage.cachedInputTokens, reported);
  assert.equal(usage.cacheReportedInputTokens, cold.inputTokens + warm.inputTokens);
  assert.equal(usage.inputTokens, cold.inputTokens + warm.inputTokens + unreported.inputTokens);
  assert.equal(usage.remainingInputTokens, maxInput - usage.inputTokens);
});
