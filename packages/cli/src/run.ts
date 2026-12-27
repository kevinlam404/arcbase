import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadHarness } from "@arcbase/registry";
import {
  createSession, createTaskWorktree, createVerifiedPatch, runAgentLoop,
  type CommandSandbox, type ModelProvider, type RequestApproval, type TaskWorktree,
} from "@arcbase/runtime";

const registry = fileURLToPath(new URL("../../../registry/", import.meta.url));
const usage = `Usage: arcbase run coding --task "Describe the change"

Run from the root of a Git repository with at least one commit.
The unified patch goes to stdout. Verification and the review worktree path go to stderr.

Configuration:
  ARCBASE_PROVIDER (openai by default, or gemini)
  OPENAI_API_KEY for OpenAI, or GEMINI_API_KEY for Gemini
  ARCBASE_MODEL (exact model ID for the selected provider)
  ARCBASE_INPUT_USD_PER_MILLION, ARCBASE_OUTPUT_USD_PER_MILLION (upper-bound token rates)
  ARCBASE_DOCKER_PATH (absolute CLI path), ARCBASE_DOCKER_IMAGE (local Linux image ID)
  ARCBASE_DOCKER_ENDPOINT (optional local Unix socket or Windows named pipe)

The image must contain Node.js, pnpm, and the dependencies needed for the project's
typecheck, build, and test scripts. Verification runs without network access.`;

export interface RunBackends {
  readonly provider: ModelProvider;
  readonly sandbox: CommandSandbox;
}

export class RunConfigurationError extends Error {}

interface RunOptions {
  readonly workspace: string;
  readonly output: (text: string) => void;
  readonly info: (text: string) => void;
  readonly configure: () => Promise<RunBackends>;
  readonly requestApproval?: RequestApproval;
  readonly signal: AbortSignal;
}

function parseCommand(args: readonly string[]) {
  try {
    const { values, positionals } = parseArgs({
      args: [...args],
      options: { task: { type: "string" }, help: { type: "boolean", short: "h" } },
      allowPositionals: true,
    });
    const coding = positionals[0] === "run" && positionals[1] === "coding" && positionals.length === 2;
    if (values.help && !values.task && (coding || positionals.length === 0 ||
        positionals.length === 1 && positionals[0] === "run")) return { kind: "help" } as const;
    const task = values.task?.trim();
    if (coding && task && !values.help) return { kind: "run", task } as const;
  } catch {}
  return { kind: "invalid" } as const;
}

export async function runCli(args: readonly string[], options: RunOptions): Promise<number> {
  const { output, info, signal } = options;
  const command = parseCommand(args);
  if (command.kind === "help") {
    output(usage + "\n");
    return 0;
  }
  if (command.kind === "invalid") {
    info('Expected arcbase run coding --task "Describe the change". Use --help for configuration.');
    return 2;
  }

  const harness = await loadHarness(registry, "harness/coding");
  if (!harness.success) {
    info(`Could not load the coding harness (${harness.error.code}).`);
    return 1;
  }

  let backends: RunBackends;
  try {
    backends = await options.configure();
  } catch (error) {
    info(signal.aborted ? "Task cancelled." : error instanceof RunConfigurationError ? error.message :
      "Could not configure the model provider and Docker sandbox. See --help.");
    return signal.aborted ? 130 : 1;
  }

  const created = createSession(harness.data, "implement", {
    capabilities: new Set(["tool-calling", "sandbox", "policy-enforcement", "verification", "prompt-caching"]),
    isReadOnlyTool: () => false,
  });
  if (!created.success) {
    info(`Could not start the session (${created.error.code}).`);
    return 1;
  }

  const session = created.data;
  const cancel = () => session.task.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  let worktree: TaskWorktree | undefined;
  let keepForReview = false;
  try {
    if (signal.aborted) {
      info("Task cancelled.");
      return 130;
    }
    try {
      worktree = await createTaskWorktree(options.workspace, session);
    } catch {
      info(signal.aborted ? "Task cancelled." : "Could not create a task worktree. Run from a repository root with a commit and resolve any Git index conflicts.");
      return signal.aborted ? 130 : 1;
    }
    const result = await runAgentLoop(session, worktree, backends.provider, { task: command.task }, {
      sandbox: backends.sandbox,
      ...(options.requestApproval && { requestApproval: options.requestApproval }),
    });
    if (!result.success) {
      info(`Task stopped (${result.error}).`);
      const blockers = result.verification?.blockers;
      if (blockers?.length) info(`Verification blockers — ${blockers.join(", ")}`);
      return signal.aborted ? 130 : 1;
    }

    let patch: string;
    try {
      patch = await createVerifiedPatch(session, worktree, result.verification, signal);
    } catch {
      keepForReview = true;
      info(signal.aborted ? "Task cancelled." : "Verification passed, but the verified patch could not be generated.");
      return signal.aborted ? 130 : 1;
    }
    if (patch) {
      keepForReview = true;
      output(patch);
    } else {
      info("No file changes from this task.");
    }
    if (result.text.trim()) info(result.text);
    info(`Verification — ${result.verification.results.map(check => check.id + " " + check.status).join(", ")}`);
    return 0;
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    if (worktree) {
      if (!keepForReview) {
        try {
          await worktree.removeIfClean();
        } catch {
          keepForReview = true;
        }
      }
      if (keepForReview) info(`Review worktree — ${worktree.path}`);
    }
  }
}
