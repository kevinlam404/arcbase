import { parseArgs } from "node:util";
import {
  createSession, createTaskWorktree, createVerifiedPatch, runAgentLoop,
  type CommandSandbox, type ModelProvider, type RequestApproval, type TaskWorktree,
} from "@arcbase/runtime";
import { CodingInstallationError, installCoding, loadInstalledCoding } from "./install.js";

const usage = `Usage: arcbase install coding
       arcbase run coding --task "Describe the change"

Run both commands from the root of a Git repository. Running a task requires a commit.
Install places the bundled coding harness in .arcbase/harness/coding.
The unified patch goes to stdout. Verification and the review worktree path go to stderr.

Configuration:
  ARCBASE_PROVIDER (openai by default, or gemini, anthropic, grok, kimi, muse, or deepseek)
  OPENAI_API_KEY, GEMINI_API_KEY, ANTHROPIC_API_KEY, XAI_API_KEY, MOONSHOT_API_KEY,
  META_API_KEY, or DEEPSEEK_API_KEY for the selected provider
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
    const [verb, harness] = positionals;
    const supported = verb === "run" || verb === "install";
    const coding = supported && harness === "coding" && positionals.length === 2;
    if (values.help && values.task === undefined && (coding || positionals.length === 0 ||
        positionals.length === 1 && supported)) return { kind: "help" } as const;
    if (coding && verb === "install" && values.task === undefined && !values.help) return { kind: "install" } as const;
    const task = values.task?.trim();
    if (coding && verb === "run" && task && !values.help) return { kind: "run", task } as const;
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
    info('Expected arcbase install coding or arcbase run coding --task "Describe the change". Use --help for configuration.');
    return 2;
  }
  if (signal.aborted) {
    info("Task cancelled.");
    return 130;
  }
  if (command.kind === "install") {
    try {
      const { version, installed } = await installCoding(options.workspace, signal);
      info(installed ? `Installed coding ${version} in .arcbase/harness/coding.` : `Coding ${version} is already installed.`);
      return 0;
    } catch (error) {
      info(signal.aborted ? "Installation cancelled." : error instanceof CodingInstallationError ? error.message :
        "Could not install the coding harness.");
      return signal.aborted ? 130 : 1;
    }
  }

  let harness;
  try {
    harness = await loadInstalledCoding(options.workspace);
  } catch (error) {
    info(error instanceof CodingInstallationError ? error.message : "Could not read the installed coding harness.");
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

  const created = createSession(harness, "implement", {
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
