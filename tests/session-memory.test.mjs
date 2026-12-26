import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadHarness } from "../packages/registry/dist/index.js";
import { createSession, createToolExecutor } from "../packages/runtime/dist/index.js";

const loaded = await loadHarness("registry", "harness/coding");
assert.equal(loaded.success, true);
const recent = ["A", "B", "C", "D"].map(text => ({ sourceId: "session-history", role: "user", text }));
const verify = { verify: candidate => candidate.content.startsWith("Decision:") || candidate.content.startsWith("Objective:") };
const compatible = { ...verify, resolveConflict: () => "keep-both" };

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "arcbase-memory-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, "sessions.sqlite");
}

function session(databasePath, sessionId = "test-session", configure = () => {}) {
  const harness = structuredClone(loaded.data);
  configure(harness);
  const created = createSession(harness, "implement", {
    capabilities: new Set([...harness.manifest.requires.capabilities, "prompt-caching"]),
    isReadOnlyTool: () => true,
    sessionMemory: { databasePath, sessionId },
  });
  assert.equal(created.success, true);
  return created.data;
}

function reserve(current, batch) {
  assert.equal(batch.success, true);
  const run = createToolExecutor(current, new Map());
  const plan = current.context.reserve([
    current.assembleSystemInstructions().data, run.assembleToolDefinitions().data, ...batch.parts,
  ]);
  assert.equal(plan.success, true);
  return plan;
}

function compact(current, text, messageId = "older-turn") {
  const history = [{
    sourceId: "session-history", role: "user", messageId, text: " detail".repeat(2100).trim() + "\n" + text,
  }, ...recent];
  const plan = reserve(current, current.context.inject({ task: "Continue the work", history }));
  const candidates = plan.summaries.flatMap(summary => summary.candidates);
  assert.ok(candidates.length > 0);
  return { plan, candidates };
}

function settle(plan) {
  plan.settle({ inputTokens: plan.inputTokens, outputTokens: 1 });
}

test("only complete candidates from settled prompts in this session can be verified and saved", async t => {
  const file = await fixture(t);
  const current = session(file);
  const { plan, candidates } = compact(current, "Decision: use cursor pagination.");
  const decision = candidates.find(candidate => candidate.slot === "decision");
  assert.throws(() => current.memory.save([decision], verify), /eligible/);
  settle(plan);
  assert.throws(() => current.memory.save([decision, { ...decision }], verify), /eligible/);
  assert.throws(() => current.memory.save(candidates, { verify: () => true }), /complete/);
  assert.throws(() => current.memory.save([decision], { verify: () => false }), /verified/);
  assert.throws(() => session(file, "another-session").memory.save([decision], verify), /eligible/);
  assert.deepEqual(current.memory.list(), []);
  current.memory.save([decision], verify);
  current.memory.save([decision], verify);
  const [saved] = current.memory.list("decision");
  assert.equal(current.memory.list().length, 1);
  assert.equal(saved.content, decision.content);
  assert.equal(saved.scopeId, "test-session");
  assert.equal(saved.sources[0].reference, decision.sources[0].reference);
  assert.ok(Number.isFinite(Date.parse(saved.lastVerifiedAt)));
  assert.deepEqual(current.memory.read(saved.id), saved);
  assert.equal(decision.verified, false);
  const discarded = compact(current, "Decision: use offsets.");
  discarded.plan.release();
  assert.throws(() => current.memory.save([discarded.candidates.find(candidate => candidate.slot === "decision")], verify), /eligible/);
});

test("approval and byte limits apply before any part of the batch is persisted", async t => {
  const file = await fixture(t);
  const current = session(file, "policy", harness => {
    Object.assign(harness.memory.scopes.session, { writeMode: "require-approval" });
    harness.memory.scopes.session.retention.maxEntryBytes = 600;
  });
  const { plan, candidates } = compact(current, "Decision: short.\nObjective:" + " long".repeat(180));
  settle(plan);
  const complete = candidates.filter(candidate => !candidate.partial);
  assert.throws(() => current.memory.save(complete, { ...verify, approve: () => true }), /byte limit/);
  assert.deepEqual(current.memory.list(), []);
  const decision = complete.filter(candidate => candidate.slot === "decision");
  assert.throws(() => current.memory.save(decision, verify), /approval/);
  assert.throws(() => current.memory.save(decision, { ...verify, approve: () => false }), /approval/);
  current.memory.save(decision, { ...verify, approve: entries => entries.length === 1 && entries[0].slot === "decision" });
  assert.equal(current.memory.list().length, 1);
});

test("retention is scoped by session and expired entries are hidden and pruned", async t => {
  const file = await fixture(t);
  const configure = harness => Object.assign(harness.memory.scopes.session.retention, { maxEntries: 2, maxAgeDays: 1 });
  const current = session(file, "primary", configure);
  const other = session(file, "secondary", configure);
  function write(current, text) {
    const { plan, candidates } = compact(current, "Decision: " + text);
    settle(plan);
    current.memory.save(candidates.filter(candidate => candidate.slot === "decision"), compatible);
  }
  write(other, "unrelated");
  write(current, "first");
  write(current, "second");
  write(current, "third");
  assert.deepEqual(current.memory.list().map(entry => entry.content), ["Decision: third", "Decision: second"]);
  assert.deepEqual(other.memory.list().map(entry => entry.content), ["Decision: unrelated"]);
  const expired = current.memory.list()[0];
  const db = new DatabaseSync(file);
  try {
    db.prepare("UPDATE session_memory SET expires_at = ? WHERE id = ?").run(Date.now() - 100, expired.id);
    assert.equal(current.memory.read(expired.id), undefined);
    write(current, "fourth");
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM session_memory WHERE id = ?").get(expired.id).count, 0);
  } finally {
    db.close();
  }
});

test("SQLite failures preserve the previous entries and surface through both context entry points", async t => {
  const file = await fixture(t);
  const current = session(file);
  const { plan, candidates } = compact(current, "Decision: saved.\nObjective: finish.");
  settle(plan);
  const [decision, objective] = candidates.filter(candidate => !candidate.partial);
  current.memory.save([decision], verify);
  const followUp = compact(current, "Decision: second write.");
  settle(followUp.plan);
  const next = followUp.candidates.find(candidate => candidate.slot === "decision");
  const database = new DatabaseSync(file);
  try {
    database.exec("CREATE TRIGGER reject_objective BEFORE INSERT ON session_memory WHEN NEW.slot = 'objective' BEGIN SELECT RAISE(ABORT, 'injected write failure'); END;");
    assert.throws(() => current.memory.save([next, objective], compatible), /injected write failure/);
    assert.deepEqual(current.memory.list().map(entry => entry.content), [decision.content]);
  } finally {
    database.close();
  }
  await writeFile(file, "invalid sqlite file");
  assert.equal(current.context.inject({ task: "Resume" }).error, "MEMORY_UNAVAILABLE");
  assert.equal((await current.context.retrieve({ task: "Resume" })).error, "MEMORY_UNAVAILABLE");
});

test("a fresh process resumes only the matching session and can read slot details by ID", async t => {
  const file = await fixture(t);
  const current = session(file);
  const { plan, candidates } = compact(current, "Decision: use cursors.\nObjective: validate export.");
  settle(plan);
  current.memory.save(candidates.filter(candidate => !candidate.partial), verify);
  const resumed = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import {loadHarness} from "./packages/registry/dist/index.js";
    import {createSession,createToolExecutor} from "./packages/runtime/dist/index.js";
    const {data:harness} = await loadHarness("registry","harness/coding");
    const capabilities = new Set([...harness.manifest.requires.capabilities,"prompt-caching"]);
    const resume = sessionId => createSession(harness,"implement",{
      capabilities,isReadOnlyTool:()=>true,sessionMemory:{databasePath:process.argv[1],sessionId}
    }).data;
    const session = resume("test-session");
    const run = createToolExecutor(session,new Map());
    const batch = await session.context.retrieve({task:"Resume the export"});
    assert.equal(batch.success,true);
    const plan = session.context.reserve([session.assembleSystemInstructions().data,run.assembleToolDefinitions().data,...batch.parts]);
    assert.equal(plan.success,true);
    const memory = plan.parts.filter(part=>part.sourceId==="session-memory").map(part=>JSON.parse(part.text));
    assert.ok(memory.every(part=>part.type==="session-memory"));
    assert.equal(plan.promptCache.partCount,2);
    assert.equal(plan.parts.at(-1).text,"Resume the export");
    assert.equal(session.memory.read(memory[0].id).content,memory[0].text);
    assert.equal(resume("another-session").memory.read(memory[0].id),undefined);
    assert.equal(resume("another-session").context.inject({task:"Resume"}).parts.some(part=>part.sourceId==="session-memory"),false);
    plan.release();
    console.log(JSON.stringify(memory.map(part=>part.slot)));
  `, file], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  assert.deepEqual(resumed, ["objective", "decision"]);
});

function saveDecision(current, text, review = verify) {
  const { plan, candidates } = compact(current, "Decision: " + text);
  settle(plan);
  current.memory.save(candidates.filter(candidate => candidate.slot === "decision"), review);
}

test("re-verifying retained expired memory refreshes its age and keeps its original identity and provenance", async t => {
  const file = await fixture(t);
  const current = session(file, "refresh", harness => {
    harness.memory.maintenance.pruneExpired = false;
    harness.memory.scopes.session.retention.maxAgeDays = 1;
  });
  saveDecision(current, "use cursors");
  const [entry] = current.memory.list();
  const db = new DatabaseSync(file);
  try {
    db.prepare("UPDATE session_memory SET expires_at = ? WHERE id = ?").run(Date.now() - 200, entry.id);
  } finally {
    db.close();
  }
  assert.equal(current.memory.read(entry.id), undefined);
  saveDecision(current, "use cursors");
  const restored = current.memory.read(entry.id);
  assert.equal(restored.createdAt, entry.createdAt);
  assert.deepEqual(restored.sources, entry.sources);
  assert.ok(Date.parse(restored.expiresAt) > Date.now());
  assert.ok(Date.parse(restored.lastVerifiedAt) > Date.parse(entry.lastVerifiedAt));
  assert.equal(current.memory.list().length, 1);
});

test("conflicting values require an explicit decision and the resolution survives reopening", async t => {
  const file = await fixture(t);
  const current = session(file);
  saveDecision(current, "use tabs");
  const [original] = current.memory.list();
  assert.throws(() => saveDecision(current, "use spaces"), /conflict requires review/);
  assert.equal(current.memory.list().length, 1);
  saveDecision(current, "use spaces", {
    ...verify,
    resolveConflict(existing, incoming) {
      assert.equal(existing.id, original.id);
      assert.equal(incoming.content, "Decision: use spaces");
      return "replace";
    },
  });
  const resumed = session(file);
  saveDecision(resumed, "use tabs");
  const batch = await resumed.context.retrieve({ task: "Continue" });
  const memory = batch.parts.filter(part => part.sourceId === "session-memory").map(part => JSON.parse(part.text));
  assert.deepEqual(memory.map(part => part.text), ["Decision: use spaces"]);
  assert.equal(resumed.memory.read(original.id).content, original.content);
});

test("the reject policy refuses differing active values even when a reviewer would keep both", async t => {
  const file = await fixture(t);
  const current = session(file, "strict", harness => { harness.memory.maintenance.onConflict = "reject"; });
  saveDecision(current, "use tabs");
  assert.throws(() => saveDecision(current, "use spaces", compatible), /rejects conflicting/);
  assert.deepEqual(current.memory.list().map(entry => entry.content), ["Decision: use tabs"]);
});

test("legacy slot conflicts reach the model as references and a host can review them by ID", async t => {
  const file = await fixture(t);
  const current = session(file);
  saveDecision(current, "use tabs");
  saveDecision(current, "use spaces", compatible);
  const [newer, older] = current.memory.list("decision");
  const db = new DatabaseSync(file);
  try {
    db.exec("DROP TABLE session_memory_reviews;");
  } finally {
    db.close();
  }
  const resumed = session(file);
  const before = resumed.context.inject({ task: "Resume" });
  assert.equal(before.success, true);
  const parts = before.parts.filter(part => part.sourceId === "session-memory").map(part => JSON.parse(part.text));
  assert.equal(parts.length, 2);
  assert.ok(parts.every(part => part.status === "needs-review" && part.disclosure === "reference" && part.text === undefined));
  assert.throws(() => resumed.memory.resolveConflict(older.id, "missing", "replace"), /two active/);
  resumed.memory.resolveConflict(older.id, newer.id, "replace");
  const latest = session(file).context.inject({ task: "Resume" });
  assert.deepEqual(latest.parts.filter(part => part.sourceId === "session-memory").map(part => JSON.parse(part.text).text),
    [newer.content]);
});

test("resume keeps an on-demand reference for a slot whose full text exceeds the token budget", async t => {
  const file = await fixture(t);
  const current = session(file);
  const long = "Objective:" + " item".repeat(850);
  const history = [
    { sourceId: "session-history", role: "user", text: long + "\n" + " detail".repeat(1250) },
    ...recent,
  ];
  const initial = reserve(current, current.context.inject({ task: "Work", history }));
  const candidates = initial.summaries.flatMap(summary => summary.candidates);
  settle(initial);
  current.memory.save(candidates, verify);
  const resumed = session(file);
  const plan = reserve(resumed, await resumed.context.retrieve({ task: "Resume the objective" }));
  const part = plan.parts.find(part => part.sourceId === "session-memory");
  assert.ok(part);
  const ref = JSON.parse(part.text);
  assert.equal(ref.disclosure, "reference");
  assert.equal(ref.slot, "objective");
  assert.equal(ref.text, undefined);
  assert.equal(resumed.memory.read(ref.id).content, long);
  assert.equal(plan.inputTokens, plan.parts.reduce((total, item) => total + resumed.context.countTokens(item.text), 0));
  plan.release();
});

test("resume budgets for later slot references before spending the available tokens on full text", async t => {
  const file = await fixture(t);
  const current = session(file);
  const firstText = "Objective:" + " item".repeat(560);
  const secondText = "Decision:" + " choice".repeat(450);
  const history = [
    { sourceId: "session-history", role: "user", text: firstText + "\n" + secondText + "\n" + " detail".repeat(1100) },
    ...recent,
  ];
  const initial = reserve(current, current.context.inject({ task: "Work", history }));
  settle(initial);
  current.memory.save(initial.summaries.flatMap(summary => summary.candidates), verify);
  const full = current.context.inject({ task: "Resume" }).parts.filter(part => part.sourceId === "session-memory");
  const limit = current.context.countTokens(full[0].text) + 1;
  const resumed = session(file, "test-session", harness => {
    harness.context.sources.find(source => source.id === "session-memory").maxTokens = limit;
  });
  const plan = reserve(resumed, resumed.context.inject({ task: "Resume" }));
  const slots = plan.parts.filter(part => part.sourceId === "session-memory");
  assert.deepEqual(slots.map(part => JSON.parse(part.text).slot), ["objective", "decision"]);
  assert.ok(slots.reduce((total, part) => total + part.tokens, 0) <= limit);
  assert.equal(JSON.parse(slots[0].text).disclosure, "reference");
  assert.equal(JSON.parse(slots[1].text).text, secondText);
  plan.release();
});
