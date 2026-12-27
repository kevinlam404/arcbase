import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { discoverHarnesses, loadHarness } from "../packages/registry/dist/index.js";
import { parseYaml, validateHarnessManifest } from "../packages/validator/dist/index.js";
import {
  completeTask, createCommandTool, createDockerSandbox, createFileTools,
  createOpenAIProvider, createSession, createTaskWorktree, createToolExecutor, runModelTurn,
} from "../packages/runtime/dist/index.js";

const loaded = await loadHarness("registry", "harness/coding");
assert.equal(loaded.success, true);
const harness = loaded.data;

test("the built validator ships schemas and validates the discovered coding harness", async () => {
  const discovered = await discoverHarnesses("registry");
  assert.deepEqual(discovered.data.map(item => item.id), ["harness/coding"]);
  const schema = await readFile("packages/validator/dist/schemas/harness/manifest.schema.json", "utf8");
  assert.equal(JSON.parse(schema).$id, "https://arcbase.dev/schemas/harness/manifest.schema.json");
  assert.equal(validateHarnessManifest(harness.manifest).success, true);
  assert.equal(validateHarnessManifest({ ...harness.manifest, id: "../outside" }).success, false);
  assert.equal(parseYaml("name: first\nname: duplicate").success, false);
});

test("required Git inspection uses the approved worktree snapshot and never dispatches shell Git", async t => {
  const root = await mkdtemp(join(tmpdir(), "arcbase-test-"));
  const memoryRoot = await mkdtemp(join(tmpdir(), "arcbase-worktree-memory-"));
  t.after(() => rm(memoryRoot, { recursive: true, force: true }));
  const sessionMemory = { databasePath: join(memoryRoot, "session.sqlite"), sessionId: "verify-export" };
  let tree;
  const approve = async () => true;
  t.after(async () => {
    if (tree) {
      await tree.rollback(approve);
      await tree.removeIfClean();
    }
    await rm(root, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync("git", ["-C", root, "-c", "core.hooksPath=/dev/null", ...args], { stdio: "pipe" });
  git("init", "-q");
  await writeFile(join(root, "demo.ts"), "original");
  await writeFile(join(root, ".env"), "private");
  await writeFile(join(root, "fixture.txt"), "Fixture value\n" + "AIza" + "x".repeat(35));
  git("add", "demo.ts", "fixture.txt");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");

  const support = {
    capabilities: new Set([...harness.manifest.requires.capabilities, "prompt-caching"]),
    isReadOnlyTool: () => false,
    sessionMemory,
  };
  const session = createSession(harness, "implement", support).data;
  const modelCache = new Map();
  function settleModelTurn(plan) {
    const { key, partCount, estimatedTokens } = plan.promptCache;
    const prefix = JSON.stringify(plan.parts.slice(0, partCount).map(({ sourceId, text }) => [sourceId, text]));
    const cached = modelCache.get(key);
    if (cached !== undefined) assert.equal(cached, prefix);
    const cachedInputTokens = cached === undefined ? 0 : estimatedTokens;
    modelCache.set(key, prefix);
    plan.settle({ inputTokens: plan.inputTokens, outputTokens: 1, cachedInputTokens });
    return cachedInputTokens;
  }
  tree = await createTaskWorktree(root, session);
  const docker = createDockerSandbox({ dockerPath: resolve("unused-docker"), image: "sha256:" + "0".repeat(64) });
  const commands = [];
  let failTests = true;
  const sandbox = {
    supports: docker.supports,
    async execute(request) {
      commands.push(request.command);
      const failed = failTests && request.command === "project.test";
      return { exitCode: failed ? 1 : 0, stdout: "", stderr: "", truncated: false };
    },
  };
  const handlers = await createFileTools(session, tree);
  const local = createToolExecutor(session, new Map([["bash", createCommandTool(session, tree)]]), approve);
  const definitions = local.assembleToolDefinitions();
  assert.deepEqual(definitions.definitions[0].parameters.properties.command.enum, ["git.diff", "git.status"]);
  assert.equal((await local("bash", { command: "project.build" })).error, "SANDBOX_UNAVAILABLE");
  assert.equal((await local("bash", { command: "git.diff", args: ["--secret"] })).error, "INVALID_INPUT");
  handlers.set("bash", createCommandTool(session, tree, sandbox));
  handlers.set("test", createCommandTool(session, tree, sandbox, "test"));
  const run = createToolExecutor(session, handlers, approve);
  const deny = createToolExecutor(session, handlers, async () => false);
  assert.equal((await deny("bash", { command: "git.diff" })).error, "APPROVAL_REJECTED");
  assert.equal((await run("bash", { command: "git.push" })).error, "POLICY_DENIED");
  assert.equal((await run("bash", { command: "git.status" })).data.stdout, "");
  assert.equal((await run("edit", { path: "demo.ts", oldText: "original", newText: "updated" })).data.applied, true);
  const content = "export const sample = '" + " word".repeat(350) + "';";
  assert.equal((await run("write", { path: "new.ts", content })).data.applied, true);
  const history = [];
  for (let i = 0; i < 6; i++) {
    const result = await run("read", { path: "new.ts" });
    assert.equal(result.data, content);
    history.push({ role: "tool", sourceId: "recent-tool-results", callId: String(i), result });
  }
  const batch = await session.context.retrieve({ task: "Check the new export", history });
  assert.equal(batch.success, true);
  const plan = session.context.reserve([
    session.assembleSystemInstructions().data, run.assembleToolDefinitions().data, ...batch.parts,
  ]);
  assert.equal(plan.success, true);
  assert.deepEqual(plan.omitted.map(item => item.reason), ["DUPLICATE_TOOL_RESULT"]);
  assert.equal(plan.prunedTokens, session.context.countTokens(batch.parts[0].text));
  assert.equal(JSON.parse(plan.parts[2].text).callId, "1");
  assert.equal((await completeTask(session, tree, sandbox, approve)).error, "TASK_BUSY");
  assert.equal(settleModelTurn(plan), 0);
  const expanded = await session.context.retrieve({
    task: "Check the new export",
    history: [
      { role: "user", sourceId: "session-history", text: "Objective: validate the export.\n" + " detail".repeat(2100) },
      ...history,
    ],
  });
  assert.equal(expanded.success, true);
  const compacted = session.context.reserve([
    session.assembleSystemInstructions().data, run.assembleToolDefinitions().data, ...expanded.parts,
  ]);
  assert.equal(compacted.success, true);
  assert.equal(compacted.summaries[0].candidates[0].content, "Objective: validate the export.");
  assert.ok(compacted.compactedTokens > 2000);
  assert.equal(compacted.prunedTokens, plan.prunedTokens);
  assert.equal((await completeTask(session, tree, sandbox, approve)).error, "TASK_BUSY");
  assert.equal(settleModelTurn(compacted), plan.promptCache.estimatedTokens);

  const narrative = [
    {
      role: "user", sourceId: "session-history", messageId: "check-export",
      text: "Objective: inspect the export.\n" + " detail".repeat(1250),
    },
    history[0],
    {
      role: "assistant", sourceId: "session-history", messageId: "export-checked",
      text: "Completed: found the export.\n" + " detail".repeat(900),
    },
    ...Array.from({ length: 4 }, (_, i) => ({ role: "user", sourceId: "session-history", text: "Follow-up " + i })),
  ];
  const withNarrative = await session.context.retrieve({ task: "Check the new export", history: narrative });
  assert.equal(withNarrative.success, true);
  const ordered = session.context.reserve([
    session.assembleSystemInstructions().data, run.assembleToolDefinitions().data, ...withNarrative.parts,
  ]);
  assert.equal(ordered.success, true);
  assert.deepEqual(ordered.summaries.map(summary => summary.indices), [[2], [4]]);
  assert.equal(ordered.parts[3].kind, "tool-result");
  assert.equal(JSON.parse(ordered.parts[3].text).callId, history[0].callId);
  const [completedCheck] = ordered.summaries[1].candidates;
  assert.equal(completedCheck.slot, "completed");
  assert.equal(completedCheck.verified, false);
  assert.equal(settleModelTurn(ordered), plan.promptCache.estimatedTokens);
  assert.equal(session.context.usage.cachedInputTokens, 2 * plan.promptCache.estimatedTokens);
  assert.equal(session.context.usage.inputTokens, plan.inputTokens + compacted.inputTokens + ordered.inputTokens);
  const objective = ordered.summaries[0].candidates.find(candidate => candidate.slot === "objective");
  session.memory.save([objective], { verify: candidate => candidate.content === "Objective: inspect the export." });
  const resumed = createSession(harness, "implement", support).data;
  const recalled = await resumed.context.retrieve({ task: "Continue verifying the export" });
  assert.equal(recalled.success, true);
  const nextPrompt = resumed.context.reserve([
    resumed.assembleSystemInstructions().data, createToolExecutor(resumed, new Map()).assembleToolDefinitions().data, ...recalled.parts,
  ]);
  assert.equal(nextPrompt.success, true);
  const recalledSlot = nextPrompt.parts.find(part => part.sourceId === "session-memory");
  assert.equal(JSON.parse(recalledSlot.text).text, objective.content);
  assert.equal(nextPrompt.promptCache.partCount, 2);
  nextPrompt.release();

  const provider = createOpenAIProvider({
    apiKey: "fixture-key",
    model: "fixture-model",
    pricing: { maxInputUsdPerMillion: 1, maxOutputUsdPerMillion: 2 },
    async fetch(url, init) {
      const body = JSON.parse(init.body);
      assert.ok(body.input.some(item => item.content.includes(objective.content)));
      assert.ok(body.tools.some(tool => tool.name === "read"));
      assert.ok(!body.tools.find(tool => tool.name === "bash").parameters.properties.command.enum.includes("git.push"));
      if (url.endsWith("/input_tokens")) return Response.json({ input_tokens: 2000 });
      assert.equal((await run("read", { path: "new.ts" })).error, "TASK_BUSY");
      assert.equal((await completeTask(session, tree, sandbox, approve)).error, "TASK_BUSY");
      assert.equal(body.prompt_cache_key, plan.promptCache.key);
      assert.equal(body.service_tier, "default");
      return Response.json({
        model: "fixture-model",
        service_tier: "default",
        status: "completed",
        output: [{ type: "function_call", call_id: "read-export", name: "read", arguments: '{"path":"new.ts"}' }],
        usage: {
          input_tokens: 2000, output_tokens: 20,
          input_tokens_details: { cached_tokens: plan.promptCache.estimatedTokens },
        },
      });
    },
  });
  const callsBeforeTurn = session.usage.toolCalls;
  const turn = await runModelTurn(session, run, provider, { task: "Read the new export before verification" });
  assert.equal(turn.success, true);
  assert.equal(session.usage.toolCalls, callsBeforeTurn);
  const [requested] = turn.data.toolCalls;
  assert.equal(requested.id, "read-export");
  assert.equal((await run(requested.name, requested.arguments)).data, content);
  assert.equal(session.context.usage.cachedInputTokens, 3 * plan.promptCache.estimatedTokens);

  const sensitiveRead = await run("read", { path: "fixture.txt" });
  assert.equal(sensitiveRead.success, true);
  let contacted = false;
  const rejected = await runModelTurn(session, run, {
    pricing: { maxInputUsdPerMillion: 1, maxOutputUsdPerMillion: 2 },
    async countInputTokens() { contacted = true; return 2000; },
    async generate() { contacted = true; throw new Error("Sensitive input reached the provider"); },
  }, {
    task: "Inspect the fixture",
    history: [{ role: "tool", sourceId: "recent-tool-results", callId: "inspect-fixture", result: sensitiveRead }],
  });
  assert.equal(rejected.error, "SENSITIVE_CONTEXT");
  assert.equal(contacted, false);

  const unexpectedTier = createOpenAIProvider({
    apiKey: "fixture-key",
    model: "fixture-model",
    pricing: { maxInputUsdPerMillion: 1, maxOutputUsdPerMillion: 2 },
    async fetch(url) {
      if (url.endsWith("/input_tokens")) return Response.json({ input_tokens: 2000 });
      return Response.json({
        model: "fixture-model", service_tier: "priority", status: "completed", output: [],
        usage: { input_tokens: 2000, output_tokens: 20 },
      });
    },
  });
  const beforeMismatch = session.context.usage.inputTokens;
  assert.equal((await runModelTurn(session, run, unexpectedTier, { task: "Review the export" })).error, "PROVIDER_BILLING_MISMATCH");
  assert.equal(session.context.usage.inputTokens, beforeMismatch + 2000);
  assert.equal((await runModelTurn(session, run, provider, { task: "Review the export" })).error, "PROVIDER_BILLING_MISMATCH");

  const blocked = await completeTask(session, tree, sandbox, approve);
  assert.deepEqual(blocked.blockers, ["tests"]);
  failTests = false;
  const completed = await completeTask(session, tree, sandbox, approve);
  assert.equal(completed.success, true);
  const diff = completed.results.find(result => result.id === "diff");
  assert.equal(diff.status, "passed");
  assert.deepEqual(diff.output.stdout.split("\n").sort(), ["A\tnew.ts", "M\tdemo.ts"]);
  assert.deepEqual([...new Set(commands)].sort(), ["project.build", "project.test", "project.typecheck"]);
  assert.equal(await readFile(join(root, "demo.ts"), "utf8"), "original");
});
