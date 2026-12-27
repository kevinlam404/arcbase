import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runCli } from "../packages/cli/dist/run.js";
import { createDockerSandbox, createGeminiProvider } from "../packages/runtime/dist/index.js";

const bin = fileURLToPath(new URL("../packages/cli/bin/arcbase.mjs", import.meta.url));
const task = "Change the configured limit to 2.";
const committed = '{"limit":1,"owner":"original"}\n';
const baseline = '{"limit":1,"owner":"local"}\n';
const changed = '{"limit":2,"owner":"local"}\n';
const verificationActions = new Set(["project.typecheck", "project.build", "project.test", "git.diff"]);
const approveVerification = async request =>
  request.actions.length === 1 && verificationActions.has(request.actions[0]);

function run(args, options = {}) {
  const stdout = [];
  const stderr = [];
  const result = runCli(args, {
    workspace: process.cwd(),
    signal: new AbortController().signal,
    output: chunk => stdout.push(chunk),
    info: line => stderr.push(line),
    async configure() { assert.fail("This command should not configure backends"); },
    ...options,
  });
  return { result, stdout, stderr };
}

test("arcbase help works through the executable entry point", () => {
  const result = spawnSync(process.execPath, [bin, "--help"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /arcbase run coding --task/);
  assert.match(result.stdout, /GEMINI_API_KEY/);
  assert.equal(result.stderr, "");
});

test("the executable selects Gemini credentials without requiring an OpenAI key", () => {
  const env = { ...process.env, ARCBASE_PROVIDER: "gemini", GEMINI_API_KEY: "", OPENAI_API_KEY: "" };
  const result = spawnSync(process.execPath, [bin, "run", "coding", "--task", task], { env, encoding: "utf8" });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Set GEMINI_API_KEY/);
  assert.doesNotMatch(result.stderr, /OPENAI_API_KEY/);
});

test("invalid commands and blank tasks exit before configuring backends", async () => {
  for (const args of [["run", "coding"], ["run", "coding", "--task", "  "], ["run", "other", "--task", task], ["--unknown"]]) {
    const { result, stdout, stderr } = run(args);
    assert.equal(await result, 2);
    assert.equal(stdout.join(""), "");
    assert.match(stderr.join("\n"), /--help/);
  }
});

test("unavailable backends fail before a worktree or model turn", async () => {
  const { result, stdout, stderr } = run(["run", "coding", "--task", task], {
    async configure() { throw new Error("test-sensitive-config"); },
  });
  assert.equal(await result, 1);
  assert.equal(stdout.join(""), "");
  assert.match(stderr.join("\n"), /Could not configure/);
  assert.doesNotMatch(stderr.join("\n"), /test-sensitive-config|Review worktree/);
});

async function fixture(t) {
  const temp = await realpath(tmpdir());
  const workspace = await mkdtemp(join(temp, "arcbase-cli-test-"));
  const git = (...args) => execFileSync("git", [
    "-C", workspace, "-c", "core.hooksPath=/dev/null", "-c", "core.autocrlf=false", ...args,
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q");
  t.after(async () => {
    for (const line of git("worktree", "list", "--porcelain").split(/\r?\n/)) {
      if (!line.startsWith("worktree ")) continue;
      const candidate = await realpath(line.slice(9));
      if (dirname(candidate) === temp && candidate.slice(temp.length + 1).startsWith("arcbase-task-")) {
        git("worktree", "remove", "--force", candidate);
      }
    }
    await rm(workspace, { recursive: true, force: true });
  });
  await writeFile(join(workspace, "settings.json"), committed);
  git("add", "settings.json");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  await writeFile(join(workspace, "settings.json"), baseline);
  await writeFile(join(workspace, "local.txt"), "Existing untracked file\n");
  return { workspace, git };
}

function backends(workspace, { failBuild = false, createFile = false } = {}) {
  const commands = [];
  const admission = createDockerSandbox({ dockerPath: join(workspace, "unused"), image: "sha256:" + "0".repeat(64) });
  const usage = { inputTokens: 800, outputTokens: 25 };
  let turns = 0;
  return {
    commands,
    get turns() { return turns; },
    provider: {
      pricing: { maxInputUsdPerMillion: 1, maxOutputUsdPerMillion: 2 },
      async countInputTokens() { return 800; },
      async generate(request) {
        if (++turns === 1) {
          assert.equal(request.input.at(-1).text, task);
          const tool = createFile
            ? { id: "create", name: "write", arguments: { path: "added.txt", content: "Added by arcbase\n" } }
            : { id: "edit", name: "edit", arguments: { path: "settings.json", oldText: '"limit":1', newText: '"limit":2' } };
          assert.ok(request.tools.some(definition => definition.name === tool.name));
          return { success: true, data: { status: "completed", text: "", toolCalls: [tool], usage } };
        }
        if (turns === 2) {
          const result = request.input.map(part => {
            try { return JSON.parse(part.text); } catch { return undefined; }
          }).find(item => item?.role === "tool");
          assert.equal(result?.result?.data?.applied, true);
        }
        if (failBuild && turns === 3) {
          return { success: true, data: { status: "refused", text: "Stop after failed build.", toolCalls: [], usage } };
        }
        assert.equal(turns, 2);
        return { success: true, data: { status: "completed", text: "The requested change is complete.", toolCalls: [], usage } };
      },
    },
    sandbox: {
      supports: admission.supports,
      async execute(request, signal) {
        signal.throwIfAborted();
        commands.push(request.command);
        const path = createFile ? "added.txt" : "settings.json";
        const file = request.snapshot.entries.find(entry => entry.path === path);
        assert.equal(await file?.content?.text(), createFile ? "Added by arcbase\n" : changed);
        return {
          exitCode: failBuild && request.command === "project.build" ? 1 : 0,
          stdout: "", stderr: "", truncated: false,
        };
      },
    },
  };
}

test("arcbase run edits once, passes required checks, and prints an applyable agent-only patch", async t => {
  const { workspace, git } = await fixture(t);
  const scripted = backends(workspace);
  const { result, stdout, stderr } = run(["run", "coding", "--task", task], {
    workspace, configure: async () => scripted, requestApproval: approveVerification,
  });
  assert.equal(await result, 0, stderr.join("\n"));
  assert.equal(scripted.turns, 2);
  assert.deepEqual(scripted.commands, ["project.typecheck", "project.build", "project.test"]);
  assert.match(stderr.join("\n"), /typecheck passed, build passed, tests passed, diff passed/);
  const worktree = stderr.find(line => line.startsWith("Review worktree — ")).slice("Review worktree — ".length);
  assert.equal(await readFile(join(worktree, "settings.json"), "utf8"), changed);
  assert.equal(await readFile(join(workspace, "settings.json"), "utf8"), baseline);
  const patch = stdout.join("");
  assert.match(patch, /diff --git a\/settings\.json b\/settings\.json/);
  assert.ok(patch.includes('-' + baseline) && patch.includes('+' + changed));
  assert.doesNotMatch(patch, /local\.txt|original|Verification/);
  const patchFile = join(workspace, "review.patch");
  await writeFile(patchFile, patch);
  git("apply", "--check", patchFile);
});

test("arcbase run returns a patch that can create a new file", async t => {
  const { workspace, git } = await fixture(t);
  const scripted = backends(workspace, { createFile: true });
  const { result, stdout, stderr } = run(["run", "coding", "--task", task], {
    workspace, configure: async () => scripted, requestApproval: approveVerification,
  });
  assert.equal(await result, 0, stderr.join("\n"));
  const patch = stdout.join("");
  assert.match(patch, /new file mode 100644/);
  assert.match(patch, /\+Added by arcbase/);
  const patchFile = join(workspace, "review.patch");
  await writeFile(patchFile, patch);
  git("apply", "--check", patchFile);
});

test("failed verification withholds the patch and preserves the changed worktree", async t => {
  const { workspace } = await fixture(t);
  const scripted = backends(workspace, { failBuild: true });
  const { result, stdout, stderr } = run(["run", "coding", "--task", task], {
    workspace, configure: async () => scripted, requestApproval: approveVerification,
  });
  assert.equal(await result, 1, stderr.join("\n"));
  assert.equal(stdout.join(""), "");
  assert.match(stderr.join("\n"), /Verification blockers — build/);
  const worktree = stderr.find(line => line.startsWith("Review worktree — ")).slice("Review worktree — ".length);
  assert.equal(await readFile(join(worktree, "settings.json"), "utf8"), changed);
  assert.equal(await readFile(join(workspace, "settings.json"), "utf8"), baseline);
});

test("the CLI can read, edit, and return a verified patch through the Gemini adapter", async t => {
  const { workspace, git } = await fixture(t);
  const { sandbox, commands } = backends(workspace);
  let turns = 0;
  const provider = createGeminiProvider({
    apiKey: "fixture-gemini-key", model: "gemini-test",
    pricing: { maxInputUsdPerMillion: 0.30, maxOutputUsdPerMillion: 2.50 },
    async fetch(url, request) {
      if (url.endsWith(":countTokens")) return Response.json({ totalTokens: 800 });
      const body = JSON.parse(request.body);
      const input = body.contents[0].parts;
      let part;
      if (++turns === 1) {
        assert.equal(input.at(-1).text, task);
        part = { functionCall: { name: "read", args: { path: "settings.json" } } };
      } else if (turns === 2) {
        assert.ok(input.some(item => item.text.includes("settings.json")));
        assert.ok(input.some(item => item.text.includes(JSON.stringify(baseline))));
        part = { functionCall: { name: "edit", args: { path: "settings.json", oldText: '"limit":1', newText: '"limit":2' } } };
      } else {
        assert.equal(turns, 3);
        assert.ok(input.some(item => item.text.includes('"applied":true')));
        part = { text: "Changed and verified." };
      }
      return Response.json({
        modelVersion: "gemini-test",
        usageMetadata: { promptTokenCount: 800, candidatesTokenCount: 25, totalTokenCount: 825 },
        candidates: [{ finishReason: "STOP", content: { role: "model", parts: [part] } }],
      });
    },
  });
  const { result, stdout, stderr } = run(["run", "coding", "--task", task], {
    workspace, configure: async () => ({ provider, sandbox }), requestApproval: approveVerification,
  });
  assert.equal(await result, 0, stderr.join("\n"));
  assert.equal(turns, 3);
  assert.deepEqual(commands, ["project.typecheck", "project.build", "project.test"]);
  assert.match(stderr.join("\n"), /typecheck passed, build passed, tests passed, diff passed/);
  assert.equal(await readFile(join(workspace, "settings.json"), "utf8"), baseline);
  const filename = join(workspace, "review.patch");
  await writeFile(filename, stdout.join(""));
  git("apply", "--check", filename);
});
