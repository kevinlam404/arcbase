import assert from "node:assert/strict";
import { test } from "node:test";
import { loadHarness } from "../packages/registry/dist/index.js";
import { createSession, createToolExecutor } from "../packages/runtime/dist/index.js";

const { data: coding } = await loadHarness("registry", "harness/coding");
const sourceId = "recent-tool-results";
const message = (role, text) => ({ role, text, sourceId: "session-history" });

function setup(policy = {}, sourceLimit = 50, mode = "analyze", countTokens = text => text.startsWith('{"role":"tool"') ? 10 : 1) {
  const harness = structuredClone(coding);
  Object.assign(harness.context.compaction, { preserveRecentTurns: 1 }, policy);
  harness.context.sources.find(source => source.id === sourceId).maxTokens = sourceLimit;
  const { data: session } = createSession(harness, mode, {
    capabilities: new Set(harness.manifest.requires.capabilities),
    isReadOnlyTool: tool => ["read", "list", "grep", "glob", "context_search", "memory_read"].includes(tool.id),
    countTokens,
  });
  const run = createToolExecutor(session, new Map([
    ["read", value => ({ actions: [], summary: "Read fixture", run: async () => value })],
  ]));
  const prefix = [session.assembleSystemInstructions().data, run.assembleToolDefinitions().data];
  async function tool(callId, value) {
    const result = await run(value === undefined ? "missing" : "read", value);
    assert.equal(result.success, value !== undefined);
    return { role: "tool", sourceId, callId, result };
  }
  function reserve(history, overhead = 0, task = "pagination", references = []) {
    const batch = session.context.inject({ task, history, references });
    assert.equal(batch.success, true);
    const plan = session.context.reserve([...prefix, ...batch.parts], overhead);
    assert.equal(plan.success, true);
    assert.equal(plan.inputTokens, plan.parts.reduce((n, part) => n + part.tokens, overhead));
    return plan;
  }
  return { session, tool, reserve, prefix };
}

function calls(plan) {
  return plan.parts.filter(part => part.kind === "tool-result").map(part => JSON.parse(part.text).callId);
}

for (const mode of ["analyze", "review", "implement"]) {
  test(mode + " prioritizes protected project instructions over recent tool results", async () => {
    const { session, reserve, tool } = setup({}, 50, mode);
    const references = [{ sourceId: "project-instructions", origin: "AGENTS.md", text: "Use pnpm." }];
    const history = [await tool("latest", "build")];
    const { context, guardrails } = session.harness;
    const window = guardrails.resources.maxContextTokens - context.reservedOutputTokens;
    const baseline = reserve(history);
    const overhead = window - baseline.inputTokens;
    baseline.release();
    const plan = reserve(history, overhead, "pagination", references);
    assert.equal(JSON.parse(plan.parts[2].text).origin, "AGENTS.md");
    assert.deepEqual(plan.omitted, [{ sourceId, index: 3, reason: "CONTEXT_LIMIT" }]);
    assert.equal(plan.needsCompaction, true);
    plan.release();
  });

  test(mode + " keeps a usable copy when a newer duplicate exceeds the source budget", async () => {
    const { tool, reserve } = setup({ strategies: ["deduplicate"] }, 100, mode, text => {
      if (!text.startsWith('{"role":"tool"')) return 1;
      return 80 + JSON.parse(text).callId.length;
    });
    const history = [await tool("a", "same"), await tool("b", "same"), await tool("x".repeat(30), "same")];
    const plan = reserve(history);
    assert.deepEqual(calls(plan), ["b"]);
    assert.deepEqual(plan.omitted.map(item => item.reason), ["DUPLICATE_TOOL_RESULT", "SOURCE_LIMIT"]);
    assert.equal(plan.prunedTokens, 81);
    plan.release();
  });

  test(mode + " matches nested output values without matching JSON field names", async () => {
    const { tool, reserve } = setup({ preserveRecentTurns: 0 }, 25, mode);
    const history = [await tool("hit", { rows: [{ label: "data" }] }), await tool("miss", { data: "build" })];
    const plan = reserve(history, 0, "data");
    assert.deepEqual(calls(plan), ["hit"]);
    assert.equal(plan.omitted[0].reason, "IRRELEVANT_TOOL_RESULT");
    plan.release();
  });
}

test("history prunes duplicate, unrelated and oldest results in that order at the source threshold", async () => {
  const { tool, reserve, session } = setup();
  const history = await Promise.all(["pagination one", "pagination two", "pagination three", "build", "pagination two", "latest"]
    .map((value, index) => tool(String(index), value)));
  const original = structuredClone(history);
  const small = reserve(history.slice(0, 3));
  assert.equal(small.prunedTokens, 0);
  small.release();
  const boundary = reserve(history.slice(0, 4));
  assert.equal(boundary.prunedTokens, 10);
  boundary.release();
  const plan = reserve(history);
  assert.deepEqual(calls(plan), ["2", "4", "5"]);
  assert.deepEqual(plan.omitted.map(item => [item.index, item.reason]), [
    [2, "OLD_TOOL_RESULT"], [3, "DUPLICATE_TOOL_RESULT"], [5, "IRRELEVANT_TOOL_RESULT"],
  ]);
  assert.equal(plan.prunedTokens, 30);
  assert.equal(session.context.usage.reservedInputTokens, plan.inputTokens);
  plan.release();
  assert.deepEqual(history, original);
  const retry = reserve(history);
  assert.deepEqual(retry.parts, plan.parts);
  retry.settle({ inputTokens: retry.inputTokens, outputTokens: 2 });
  assert.equal(session.context.usage.inputTokens, retry.inputTokens);
});

test("recent exchanges, multiple tool results, user messages and failed calls survive window pressure", async () => {
  const { session, reserve, tool } = setup({}, 100);
  const history = [
    message("user", "old"), message("assistant", "investigate"),
    await tool("failure"), await tool("obsolete", "build"),
    message("user", "new"), message("assistant", "inspect"),
    await tool("first", "build"), await tool("second", "build"),
  ];
  const { context, guardrails } = session.harness;
  const window = guardrails.resources.maxContextTokens - context.reservedOutputTokens;
  const baseline = reserve(history);
  assert.equal(baseline.prunedTokens, 0);
  const overhead = Math.ceil(window * context.compaction.threshold) - baseline.inputTokens;
  baseline.release();
  const plan = reserve(history, overhead);
  assert.deepEqual(calls(plan), ["failure", "first", "second"]);
  assert.equal(plan.prunedTokens, 10);
  assert.equal(plan.needsCompaction, false);
  assert.deepEqual(plan.parts.filter(p => p.sourceId === "session-history").map(p => JSON.parse(p.text).text),
    ["old", "investigate", "new", "inspect"]);
  plan.release();
});

test("pruning cannot bypass workspace checks or discard protected errors to fit a hard limit", async () => {
  const { session, tool, reserve, prefix } = setup({ preserveRecentTurns: 0 }, 10);
  const failures = [await tool("failed-1"), await tool("failed-2")];
  const batch = session.context.inject({ task: "pagination", history: failures });
  assert.equal(batch.success, true);
  const empty = createToolExecutor(session, new Map());
  const plan = session.context.reserve([
    session.assembleSystemInstructions().data, empty.assembleToolDefinitions().data, ...batch.parts,
  ]);
  assert.equal(plan.error, "INVALID_TOOL_RESULT");
  assert.equal(session.context.reserve([...prefix, ...batch.parts]).error, "SOURCE_LIMIT");
  const retry = reserve([failures[0]]);
  retry.release();
});

test("pruning honors strategy toggles and protected sources, and snapshots settings per session", async () => {
  for (const policy of [{ enabled: false }, { strategies: [] }, { preserveSources: [sourceId] },
    { strategies: ["summarize-history"] }, { strategies: ["deduplicate"] }, { preserveRecentTurns: 4 }]) {
    const { session, reserve, tool } = setup(policy);
    session.harness.context.compaction.preserveRecentTurns = 0;
    const history = await Promise.all(["a", "b", "c", "d"].map(id => tool(id, id)));
    const plan = reserve(history);
    assert.deepEqual(calls(plan), ["a", "b", "c", "d"]);
    assert.equal(plan.prunedTokens, 0);
    plan.release();
  }
});

test("zero protected turns still preserves failures and hard limits still apply", async () => {
  const { reserve, tool } = setup({ preserveRecentTurns: 0 }, 20);
  const plan = reserve([await tool("failure"), await tool("old", "build")]);
  assert.deepEqual(calls(plan), ["failure"]);
  plan.release();
  const disabled = setup({ enabled: false }, 10);
  const bounded = disabled.reserve([await disabled.tool("a", "a"), await disabled.tool("b", "b")]);
  assert.equal(bounded.omitted[0].reason, "SOURCE_LIMIT");
  assert.equal(bounded.prunedTokens, 0);
  bounded.release();
});
