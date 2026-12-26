import assert from "node:assert/strict";
import { test } from "node:test";
import { loadHarness } from "../packages/registry/dist/index.js";
import { createContextCompactTool, createSession, createToolExecutor } from "../packages/runtime/dist/index.js";

const { data: coding } = await loadHarness("registry", "harness/coding");
const message = (text, role = "user") => ({ sourceId: "session-history", role, text });
const recent = Array.from({ length: 4 }, (_, i) => message("Recent " + i));
const old = message("Objective: support paging.\nDecision: use cursors.\n" + " background".repeat(2100));
const short = message("First point. Second point.\nNext: review.\n" + " background".repeat(300));

function setup(policy = {}, mode = "implement", configure = () => {}) {
  const harness = structuredClone(coding);
  Object.assign(harness.context.compaction, policy);
  configure(harness);
  const { data: session } = createSession(harness, mode, {
    capabilities: new Set(harness.manifest.requires.capabilities),
    isReadOnlyTool: () => true,
  });
  const handlers = new Map([["context_compact", createContextCompactTool(session)]]);
  handlers.set("read", value => ({ actions: [], summary: "Read fixture", run: async () => value }));
  const run = createToolExecutor(session, handlers);
  function parts(history, references = []) {
    const batch = session.context.inject({ task: "Review pagination", history, references });
    assert.equal(batch.success, true);
    return [session.assembleSystemInstructions().data, run.assembleToolDefinitions().data, ...batch.parts];
  }
  return { session, context: session.context, run, handlers, parts };
}

for (const mode of ["analyze", "review", "implement"]) {
  test(mode + " compacts older turns after pruning and keeps attributable, unverified memory candidates", () => {
    const { context, parts } = setup({ strategies: ["summarize-history"] }, mode);
    const input = parts([old, message("Completed: tests.\nIssue: flaky.\nFiles: a.ts\nNext: rerun.", "assistant"), ...recent]);
    const plan = context.reserve(input, 17);
    assert.equal(plan.success, true);
    const [summary] = plan.summaries;
    assert.deepEqual(summary.indices, [2, 3]);
    assert.deepEqual(summary.candidates.map(c => c.slot), ["objective", "decision", "completed", "issue", "file", "next"]);
    assert.equal(summary.candidates[2].role, "assistant");
    assert.equal(summary.candidates[2].verified, false);
    assert.equal(summary.candidates[2].scope, "session");
    assert.ok(Object.isFrozen(summary.candidates[2].sources[0]));
    assert.throws(() => summary.candidates.push({}), TypeError);
    assert.equal(JSON.parse(plan.parts[2].text).type, "history-summary");
    assert.deepEqual(plan.parts.slice(3).map(p => p.text), input.slice(4).map(p => p.text));
    assert.deepEqual(plan.omitted.map(p => p.reason), ["COMPACTED"]);
    assert.equal(plan.inputTokens, plan.parts.reduce((n, p) => n + context.countTokens(p.text), 17));
    assert.equal(plan.compactedTokens, plan.inputTokensBeforeCompaction - plan.inputTokens);
    assert.ok(plan.compactedTokens > 1900);
    assert.equal(plan.needsCompaction, false);
    assert.equal(context.usage.reservedInputTokens, plan.inputTokens);
    plan.settle({ inputTokens: plan.inputTokens, outputTokens: 2 });
    assert.equal(context.usage.inputTokens, plan.inputTokens);
    assert.match(input[2].text, /background/);
  });
}

test("tool requests survive release and clear on settlement", async () => {
  const { context, run, parts } = setup();
  assert.equal((await run("context_compact", { text: "fake" })).error, "INVALID_INPUT");
  assert.equal((await run("context_compact", {})).success, true);
  const input = parts([short, ...recent]);
  const plan = context.reserve(input);
  assert.ok(plan.compactedTokens > 0);
  plan.release();
  const retry = context.reserve(input);
  assert.equal(retry.compactedTokens, plan.compactedTokens);
  retry.settle({ inputTokens: retry.inputTokens, outputTokens: 1 });
  const next = context.reserve(input);
  assert.equal(next.compactedTokens, 0);
  next.release();
});

test("selectors can only choose original excerpts and must retain labeled facts and cover each message", async () => {
  const { context, parts } = setup();
  const input = parts([short, message("Another point."), ...recent]);
  for (const selection of [[999], [2, 2], [0, 4], [2], ["fake"], null]) {
    const result = await context.compact(input, { summarize: async () => selection });
    assert.equal(result.error, "INVALID_SUMMARY");
    assert.equal(context.usage.reservedInputTokens, 0);
  }
  const plan = await context.compact(input, { summarize: async excerpts => {
    assert.ok(Object.isFrozen(excerpts[0]));
    return [4, 2, 1];
  } });
  assert.deepEqual(plan.summaries[0].candidates.map(c => c.content), ["Second point.", "Next: review.", "Another point."]);
  plan.release();
});

test("selector errors release the budget, cancellation interrupts pending work and prevents overlap", async () => {
  const { session, context, parts } = setup();
  const input = parts([short, ...recent]);
  assert.equal((await context.compact(input, { summarize: async () => { throw Error(); } })).error, "COMPACTION_FAILED");
  const pending = context.compact(input, { summarize: () => new Promise(() => {}) });
  assert.equal(context.reserve(input).error, "TASK_BUSY");
  session.task.cancel();
  assert.equal((await pending).error, "TASK_CANCELLED");
  assert.equal(context.usage.reservedInputTokens, 0);
});

test("disabled and preserved sources stay untouched, and small messages never grow", async () => {
  for (const policy of [{ enabled: false }, { strategies: ["deduplicate"] }, { preserveSources: ["session-history"] }]) {
    const { context, parts } = setup(policy);
    const input = parts([old, ...recent]);
    const plan = context.reserve(input);
    assert.equal(plan.compactedTokens, 0);
    plan.release();
    if (!context.canCompact) assert.equal((await context.compact(input)).error, "COMPACTION_DISABLED");
  }
  const { context, parts } = setup();
  const plan = await context.compact(parts([message("Tiny"), ...recent]));
  assert.equal(plan.compactedTokens, 0);
  assert.equal(plan.needsCompaction, false);
  plan.release();
});

test("oversized history can fit as a summary without exceeding a source limit", () => {
  const { context, parts } = setup();
  const plan = context.reserve(parts([message("Objective: fix.\n" + " detail".repeat(4000)), ...recent]));
  assert.ok(plan.compactedTokens > 3900);
  assert.equal(plan.omitted.length, 0);
  assert.equal(plan.inputTokens, plan.inputTokensBeforeCompaction + plan.summaries[0].afterTokens);
  plan.release();
});

test("long sessions retain the opening, labeled decisions and recent turns within the history cap", () => {
  const { context, parts } = setup();
  const history = Array.from({ length: 500 }, (_, i) => message("Discuss item " + i));
  history[0] = message("Opening" + " detail".repeat(3000));
  history[30] = message("Decision: use cursors.");
  const input = parts(history);
  const plan = context.reserve(input);
  const summary = plan.summaries[0];
  assert.equal(summary.candidates[0].partial, true);
  assert.equal(summary.candidates[1].content, "Decision: use cursors.");
  assert.equal(summary.candidates.at(-1).content, "Discuss item 495");
  assert.deepEqual(plan.parts.slice(-5).map(p => p.text), input.slice(-5).map(p => p.text));
  assert.ok(plan.parts.filter(p => p.sourceId === "session-history").reduce((n, p) => n + p.tokens, 0) <= 2500);
  plan.release();
});

test("unshrinkable labeled history reports pressure without truncating a decision", () => {
  const { context, parts } = setup();
  const input = parts([message("Decision:" + " detail".repeat(2100)), ...recent]);
  const plan = context.reserve(input);
  assert.equal(plan.needsCompaction, true);
  assert.equal(plan.summaries.length, 0);
  assert.equal(plan.parts[2].text, input[2].text);
  plan.release();
});

test("stale tool definitions cannot be used after an asynchronous selection", async () => {
  const { context, parts, handlers } = setup();
  const result = await context.compact(parts([short, ...recent]), { summarize: async () => {
    handlers.clear();
    return [0, 2];
  } });
  assert.equal(result.error, "INVALID_TOOL_SOURCE");
  assert.equal(context.usage.reservedInputTokens, 0);
});

test("sensitive content never reaches an excerpt selector even when input filtering is disabled", async () => {
  const { context, parts } = setup({}, "implement", h => { h.context.integrity.filterSensitiveData = false; });
  const input = parts([message("password=example"), ...recent]);
  let called = false;
  const result = await context.compact(input, { summarize: async () => { called = true; return [0]; } });
  assert.equal(result.error, "SENSITIVE_CONTEXT");
  assert.equal(called, false);
});

test("the task deadline interrupts a pending selector", async () => {
  const { context, parts } = setup({}, "implement", h => { h.guardrails.resources.taskTimeoutMs = 100; });
  const result = await context.compact(parts([old, ...recent]), { summarize: () => new Promise(() => {}) });
  assert.equal(result.error, "TASK_TIMEOUT");
  assert.equal(context.usage.reservedInputTokens, 0);
});

test("memory references survive changes to prompt layout, transcript windows and excerpt selection", async () => {
  const { context, parts, session } = setup();
  const entry = { ...old, messageId: "message-42" };
  const first = context.reserve(parts([message("Earlier"), entry, ...recent]));
  const saved = first.summaries.flatMap(summary => summary.candidates).find(candidate => candidate.slot === "decision");
  first.release();
  const changedLayout = await context.compact(parts([entry, ...recent], [
    { sourceId: "project-instructions", origin: "AGENTS.md", text: "Use pnpm." },
  ]), { summarize: async excerpts => excerpts.filter(item => item.required).map(item => item.id) });
  const retry = changedLayout.summaries[0].candidates.find(candidate => candidate.slot === "decision");
  assert.equal(retry.content, saved.content);
  assert.notEqual(retry.turn, saved.turn);
  assert.equal(retry.sources[0].reference, saved.sources[0].reference);
  assert.equal(retry.verified, false);
  assert.equal(retry.scope, "session");
  assert.ok(session.harness.memory.scopes.session.allowedTypes.includes(retry.type));
  assert.deepEqual(JSON.parse(JSON.stringify(retry)), retry);
  changedLayout.release();

  const repeated = context.reserve(parts([entry, { ...entry, messageId: "message-43" }, ...recent]));
  const decisions = repeated.summaries[0].candidates.filter(candidate => candidate.slot === "decision");
  assert.equal(decisions[0].content, decisions[1].content);
  assert.notEqual(decisions[0].sources[0].reference, decisions[1].sources[0].reference);
  repeated.release();
  const duplicate = session.context.inject({ task: "Review pagination", history: [entry, entry] });
  assert.equal(duplicate.error, "INVALID_CONTEXT");
});

test("messages without IDs retain provenance and different messages cannot alias at the same prompt position", () => {
  const { context, parts } = setup();
  function candidate(entry, references) {
    const plan = context.reserve(parts([entry, ...recent], references));
    const decision = plan.summaries[0].candidates.find(item => item.slot === "decision");
    plan.release();
    return decision;
  }
  const first = candidate(old);
  const shifted = candidate(old, [{ sourceId: "project-instructions", origin: "AGENTS.md", text: "Use pnpm." }]);
  const different = candidate(message(old.text.replace("use cursors", "use offsets")));
  assert.notEqual(first.index, shifted.index);
  assert.equal(first.sources[0].reference, shifted.sources[0].reference);
  assert.equal(first.index, different.index);
  assert.notEqual(first.sources[0].reference, different.sources[0].reference);
});

test("compaction leaves retained tool results between the corresponding conversation excerpts", async () => {
  const { context, parts, run } = setup();
  const result = await run("read", "Cursor restored");
  assert.equal(result.success, true);
  const tool = { role: "tool", sourceId: "recent-tool-results", callId: "check-cursor", result };
  const conclusion = message("Completed: confirmed cursor state.\n" + " detail".repeat(900), "assistant");
  const question = message("Objective: inspect cursor state.\nDecision: use cursors.\n" + " detail".repeat(1250));
  const plan = context.reserve(parts([question, tool, conclusion, ...recent]));
  assert.equal(plan.success, true);
  assert.deepEqual(plan.summaries.map(summary => summary.indices), [[2], [4]]);
  assert.equal(JSON.parse(plan.parts[2].text).entries[1].text, "Decision: use cursors.");
  assert.equal(JSON.parse(plan.parts[3].text).callId, tool.callId);
  assert.equal(JSON.parse(plan.parts[4].text).entries[0].text, "Completed: confirmed cursor state.");
  assert.equal(plan.inputTokensBeforeCompaction - plan.inputTokens, plan.compactedTokens);
  plan.release();
});

test("separate summaries for one source share the same token budget", async () => {
  const limit = 80;
  const { context, parts, run } = setup({}, "implement", h => {
    h.context.sources.find(source => source.id === "session-history").maxTokens = limit;
  });
  const tools = [];
  for (let i = 0; i < 3; i++) {
    const result = await run("read", "Result " + i);
    tools.push({ role: "tool", sourceId: "recent-tool-results", callId: String(i), result });
  }
  const blocks = tools.flatMap((tool, i) => [
    message("Decision: keep result " + i + ".\n" + " detail".repeat(200)), tool,
  ]);
  const plan = context.reserve(parts([...blocks, ...recent]));
  assert.equal(plan.success, true);
  assert.ok(plan.summaries.length > 0 && plan.summaries.length < blocks.length / 2);
  assert.ok(plan.parts.filter(part => part.sourceId === "session-history").reduce((sum, part) => sum + part.tokens, 0) <= limit);
  assert.equal(plan.parts.reduce((sum, part) => sum + part.tokens, 0), plan.inputTokens);
  assert.equal(plan.needsCompaction, true);
  plan.release();
});

test("oversized protected conversation turns fail the reservation and leave enough state to retry", async () => {
  const { context, parts } = setup();
  const oversized = parts([message("Latest" + " detail".repeat(2800))]);
  const sourceFailure = { success: false, error: "SOURCE_LIMIT", sourceId: "session-history" };
  assert.deepEqual(context.reserve(oversized), sourceFailure);
  assert.deepEqual(await context.compact(oversized), sourceFailure);
  assert.equal(context.usage.reservedInputTokens, 0);
  const retry = context.reserve(parts([message("Latest")]));
  assert.equal(retry.needsCompaction, false);
  retry.release();
});

test("recent conversation turns respect the context window and remaining session input allowance", () => {
  const { session, context, parts } = setup();
  const input = parts([message("Latest" + " detail".repeat(100))]);
  const minimum = parts([]).reduce((sum, part) => sum + context.countTokens(part.text), 0);
  const { maxContextTokens, maxInputTokens } = session.harness.guardrails.resources;
  const window = maxContextTokens - session.harness.context.reservedOutputTokens;
  assert.equal(context.reserve(input, window - minimum).error, "CONTEXT_LIMIT");
  const previous = context.reserve(parts([]));
  previous.settle({ inputTokens: maxInputTokens - minimum, outputTokens: 1 });
  assert.equal(context.reserve(input).error, "INPUT_LIMIT");
  assert.equal(context.usage.reservedInputTokens, 0);
});
