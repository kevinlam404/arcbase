import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { loadHarness } from "../packages/registry/dist/index.js";
import { createDockerSandbox, createSession, createTaskWorktree, runAgentLoop } from "../packages/runtime/dist/index.js";

const loaded = await loadHarness("registry", "harness/coding");
assert.equal(loaded.success, true);
const pricing = { maxInputUsdPerMillion: 1, maxOutputUsdPerMillion: 2 };
const approve = async () => true;
const content = '{"limit":1}\n';
const changed = '{"limit":2}\n';
const task = "Change the configured limit to 2 and verify it.";
const reply = (text, toolCalls = []) => ({
  success: true, data: { status: "completed", text, toolCalls, usage: { inputTokens: 1000, outputTokens: 25 } },
});
const call = (id, name, args) => ({ id, name, arguments: args });

function model(...steps) {
  let turn = 0;
  return {
    pricing,
    get calls() { return turn; },
    async countInputTokens() { return 1000; },
    async generate(message, signal) {
      assert.ok(turn < steps.length);
      return steps[turn++](message, signal);
    },
  };
}

function items(request, type) {
  return request.input.flatMap(part => {
    try {
      const item = JSON.parse(part.text);
      if (item.role === type || item.type === type) return [item];
      if (item.role === "assistant") {
        const data = JSON.parse(item.text);
        if (data.type === type) return [data];
      }
    } catch {}
    return [];
  });
}

async function fixture(t, configure = () => {}) {
  const root = await mkdtemp(join(tmpdir(), "arcbase-loop-"));
  let worktree;
  t.after(async () => {
    try {
      if (worktree) {
        await worktree.rollback(approve);
        await worktree.removeIfClean();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  const git = (...args) => execFileSync("git", ["-C", root, "-c", "core.hooksPath=/dev/null", ...args], { stdio: "pipe" });
  git("init", "-q");
  await writeFile(join(root, "settings.json"), content);
  await writeFile(join(root, "large.txt"), " fixture".repeat(500));
  await writeFile(join(root, "medium.txt"), " fixture".repeat(60));
  git("add", "settings.json", "large.txt", "medium.txt");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  const harness = structuredClone(loaded.data);
  configure(harness);
  const created = createSession(harness, "implement", {
    capabilities: new Set(harness.manifest.requires.capabilities),
    isReadOnlyTool: () => false,
  });
  assert.equal(created.success, true);
  worktree = await createTaskWorktree(root, created.data);
  return { root, session: created.data, worktree };
}

function fixtureSandbox(check) {
  const docker = createDockerSandbox({ dockerPath: resolve("unused-docker"), image: "sha256:" + "0".repeat(64) });
  return {
    supports: docker.supports,
    async execute(request, signal) {
      signal.throwIfAborted();
      const file = request.snapshot.entries.find(entry => entry.path === "settings.json");
      const contents = await file.content.text();
      const failure = check(request.command, JSON.parse(contents));
      return { exitCode: failure ? 1 : 0, stdout: "", stderr: failure ?? "", truncated: false };
    },
  };
}

test("the scripted model reads, makes one edit, and passes all required worktree verification", async t => {
  const { root, session, worktree } = await fixture(t);
  const verified = [];
  const sandbox = fixtureSandbox((command, value) => {
    verified.push([command, value.limit]);
    return value.limit === 2 ? undefined : "Expected the configured limit to be 2.";
  });
  const provider = model(
    message => {
      assert.equal(message.input.at(-1).text, task);
      assert.ok(message.tools.some(tool => tool.name === "read"));
      return reply("", [call("read-settings", "read", { path: "settings.json" })]);
    },
    message => {
      const [read] = items(message, "tool");
      assert.equal(read.callId, "read-settings");
      assert.equal(read.arguments.path, "settings.json");
      assert.equal(read.result.data, content);
      return reply("", [call("edit-settings", "edit", { path: "settings.json", oldText: '"limit":1', newText: '"limit":2' })]);
    },
    message => {
      const edit = items(message, "tool").find(item => item.callId === "edit-settings");
      assert.equal(edit.result.data.applied, true);
      assert.equal(edit.result.data.verification[0].status, "passed");
      return reply("Updated the configured limit to 2.");
    },
  );
  const result = await runAgentLoop(session, worktree, provider, { task }, { sandbox, requestApproval: approve });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.turns, 3);
  assert.equal(result.text, "Updated the configured limit to 2.");
  assert.deepEqual(result.verification.results.map(item => [item.id, item.status]), [
    ["typecheck", "passed"], ["build", "passed"], ["tests", "passed"], ["diff", "passed"],
  ]);
  assert.deepEqual(verified, [["project.typecheck", 2], ["project.build", 2], ["project.test", 2]]);
  assert.equal(result.verification.results.find(item => item.id === "diff").output.stdout, "M\tsettings.json");
  assert.equal(await readFile(join(root, "settings.json"), "utf8"), content);
  assert.equal(await readFile(join(worktree.path, "settings.json"), "utf8"), changed);
  assert.equal(session.task.stopReason(), "TASK_COMPLETED");
});

test("a failed verification goes back to the model, which can correct the work and complete", async t => {
  const { session, worktree } = await fixture(t, harness => {
    harness.verification.checks = harness.verification.checks.filter(check => check.id === "tests");
  });
  const sandbox = fixtureSandbox((_command, value) => value.limit === 2 ? undefined : "Limit assertion failed.");
  const provider = model(
    () => reply("The task is complete."),
    message => {
      const [feedback] = items(message, "verification-feedback");
      assert.deepEqual(feedback.blockers, ["tests"]);
      assert.deepEqual(feedback.checks, [{ id: "tests", status: "failed", exitCode: 1, details: "Limit assertion failed." }]);
      return reply("", [call("fix", "edit", { path: "settings.json", oldText: '"limit":1', newText: '"limit":2' })]);
    },
    () => reply("Corrected the limit."),
  );
  const result = await runAgentLoop(session, worktree, provider, { task }, { sandbox, requestApproval: approve });
  assert.equal(result.success, true);
  assert.equal(result.turns, 3);
  assert.equal(result.verification.results[0].status, "passed");
});

test("exhausting the turn limit preserves the last verification blockers and withholds the draft", async t => {
  const { session, worktree } = await fixture(t, harness => {
    harness.verification.checks = harness.verification.checks.filter(check => check.id === "tests");
    harness.guardrails.resources.maxTurns = 1;
  });
  const sandbox = fixtureSandbox(() => "Limit assertion failed.");
  const provider = model(() => reply("Unverified draft."));
  const result = await runAgentLoop(session, worktree, provider, { task }, { sandbox, requestApproval: approve });
  assert.equal(result.success, false);
  assert.equal(result.error, "TURN_LIMIT");
  assert.equal(result.text, undefined);
  assert.deepEqual(result.verification.blockers, ["tests"]);
  assert.equal(provider.calls, 1);
  assert.equal(session.task.stopReason(), undefined);
});

test("tool IDs cannot be reused across turns and a repeated edit request is withheld", async t => {
  const { session, worktree } = await fixture(t);
  const provider = model(
    () => reply("", [call("repeat", "read", { path: "settings.json" })]),
    () => reply("", [call("repeat", "edit", { path: "settings.json", oldText: '"limit":1', newText: '"limit":2' })]),
  );
  const result = await runAgentLoop(session, worktree, provider, { task }, { requestApproval: approve });
  assert.equal(result.error, "INVALID_MODEL_RESPONSE");
  assert.equal(await readFile(join(worktree.path, "settings.json"), "utf8"), content);
  assert.equal(session.usage.toolCalls, 1);
});

test("a denied approval is reported to the model without applying the edit", async t => {
  const { session, worktree } = await fixture(t, harness => {
    harness.guardrails.controls.filesystem.protectedWritePaths.push("settings.json");
  });
  const provider = model(
    () => reply("", [call("denied", "edit", { path: "settings.json", oldText: '"limit":1', newText: '"limit":2' })]),
    message => {
      assert.equal(items(message, "tool")[0].result.error, "APPROVAL_REJECTED");
      return { success: true, data: { status: "refused", text: "Cannot proceed.", toolCalls: [], usage: { inputTokens: 1000, outputTokens: 1 } } };
    },
  );
  const result = await runAgentLoop(session, worktree, provider, { task }, { requestApproval: async () => false });
  assert.equal(result.error, "MODEL_REFUSED");
  assert.equal(await readFile(join(worktree.path, "settings.json"), "utf8"), content);
});

test("overlapping loops are refused and cancellation reaches the scripted provider", async t => {
  const { session, worktree } = await fixture(t);
  let started;
  let signal;
  const ready = new Promise(resolve => { started = resolve; });
  const provider = model((_request, activeSignal) => {
    signal = activeSignal;
    started();
    return new Promise(() => {});
  });
  const pending = runAgentLoop(session, worktree, provider, { task });
  await ready;
  assert.equal((await runAgentLoop(session, worktree, provider, { task })).error, "TASK_BUSY");
  session.task.cancel();
  assert.equal((await pending).error, "TASK_CANCELLED");
  assert.equal(signal.aborted, true);
});

test("an incomplete provider reply stops without running verification or publishing draft text", async t => {
  const { session, worktree } = await fixture(t);
  const provider = model(() => ({
    success: true,
    data: {
      status: "incomplete", incompleteReason: "output_limit", text: "Partial draft",
      toolCalls: [], usage: { inputTokens: 1000, outputTokens: 25 },
    },
  }));
  const result = await runAgentLoop(session, worktree, provider, { task });
  assert.equal(result.error, "MODEL_INCOMPLETE");
  assert.equal(result.incompleteReason, "output_limit");
  assert.equal(result.verification, undefined);
  assert.equal(result.text, undefined);
  assert.equal(provider.calls, 1);
});

test("a fresh oversized tool result reaches the next turn as a bounded notice before verification reports an unavailable sandbox", async t => {
  const { session, worktree } = await fixture(t, harness => {
    harness.context.toolOutput.maxTokens = 80;
    harness.context.compaction.preserveRecentTurns = 0;
    harness.verification.checks = harness.verification.checks.filter(check => check.id === "tests");
  });
  const provider = model(
    () => reply("", [call("large-read", "read", { path: "large.txt" })]),
    message => {
      assert.deepEqual(items(message, "tool"), [
        { role: "tool", callId: "large-read", toolId: "read", outputOmitted: true },
      ]);
      assert.ok(!message.input.some(part => part.text.includes(" fixture".repeat(30))));
      return reply("Ready for verification.");
    },
  );
  const result = await runAgentLoop(session, worktree, provider, { task }, { requestApproval: approve });
  assert.equal(result.error, "SANDBOX_UNAVAILABLE");
  assert.equal(result.text, undefined);
  assert.deepEqual(result.verification.blockers, ["tests"]);
  assert.equal(provider.calls, 2);
});

test("several fresh calls keep their own notices under a shared source budget", async t => {
  const { session, worktree } = await fixture(t, harness => {
    harness.context.sources.find(source => source.id === "recent-tool-results").maxTokens = 100;
  });
  const provider = model(
    () => reply("", [
      call("medium-read", "read", { path: "medium.txt" }),
      call("large-read", "read", { path: "large.txt" }),
    ]),
    message => {
      const [first, second] = items(message, "tool");
      assert.equal(first.callId, "medium-read");
      assert.equal(first.outputOmitted, true);
      assert.equal(second.callId, "large-read");
      assert.equal(second.outputOmitted, true);
      return { success: true, data: {
        status: "refused", text: "Stopped after the reads.", toolCalls: [], usage: { inputTokens: 1000, outputTokens: 1 },
      } };
    },
  );
  assert.equal((await runAgentLoop(session, worktree, provider, { task })).error, "MODEL_REFUSED");
  assert.equal(provider.calls, 2);
});

test("if a tool notice itself exceeds the limit the loop stops before another model call", async t => {
  const { session, worktree } = await fixture(t, harness => { harness.context.toolOutput.maxTokens = 1; });
  const provider = model(() => reply("", [call("large-read", "read", { path: "large.txt" })]));
  const result = await runAgentLoop(session, worktree, provider, { task });
  assert.equal(result.error, "TOOL_OUTPUT_LIMIT");
  assert.equal(provider.calls, 1);
});

test("verification stops at the first missing sandbox instead of consuming the remaining model turns", async t => {
  const { session, worktree } = await fixture(t, harness => {
    harness.guardrails.resources.maxTurns = 3;
    harness.verification.checks = harness.verification.checks.filter(check => check.id === "tests");
  });
  const provider = model(() => reply("First draft."));
  const result = await runAgentLoop(session, worktree, provider, { task }, { requestApproval: approve });
  assert.equal(result.error, "SANDBOX_UNAVAILABLE");
  assert.deepEqual(result.verification.blockers, ["tests"]);
  assert.equal(result.verification.results[0].status, "not-run");
  assert.equal(provider.calls, 1);
});
