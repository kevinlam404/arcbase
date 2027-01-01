import { parseArgs } from "node:util";
import {
  createSession, createTaskWorktree, createVerifiedPatch, isReadOnlyTool, runAgentLoop, runReadOnlyTask, sessionChecks,
  type CommandSandbox, type ModelProvider, type RequestApproval, type TaskWorktree,
} from "@arcbase/runtime";
import { HarnessInstallationError, installHarness, loadInstalledHarness } from "./install.js";
import { defaultProvider, providers } from "./providers.js";

const usage = `Usage: arcbase install <name> [--registry <directory>]
       arcbase run <name> [--mode <mode>] --task "Describe the task"

Example:
       arcbase install coding
       arcbase run coding --task "Describe the change"

Install places a harness in .arcbase/harness/<name> under the current directory.
By default it uses the bundled registry. A trusted local registry contains harness/<name>/manifest.yaml.
Run uses the installed domain's defaultMode unless --mode is supplied.
Read-only modes return a report on stdout and cannot run required command checks.
Writable modes require a Git root with a commit and return a unified patch on stdout.
Verification and the review worktree path go to stderr.

Configuration:
  ARCBASE_PROVIDER (default ${defaultProvider})
${Array.from(providers, ([name, provider]) => "    " + name + " uses " + provider.key).join("\n")}
  ARCBASE_MODEL (exact model ID for the selected provider)
  ARCBASE_INPUT_USD_PER_MILLION, ARCBASE_OUTPUT_USD_PER_MILLION (upper-bound token rates)
  ARCBASE_DOCKER_PATH (absolute CLI path), ARCBASE_DOCKER_IMAGE (local Linux image ID)
  ARCBASE_DOCKER_ENDPOINT (optional local Unix socket or Windows named pipe)

Docker is required for sandbox capabilities, command tools and command checks.
The image must contain the dependencies for the harness commands. Verification runs offline.`;

export interface RunBackends {
  readonly provider: ModelProvider;
  readonly sandbox?: CommandSandbox;
}

export class RunConfigurationError extends Error {}

interface RunOptions {
  readonly workspace: string;
  readonly output: (text: string) => void;
  readonly info: (text: string) => void;
  readonly configure: (needsSandbox: boolean) => Promise<RunBackends>;
  readonly requestApproval?: RequestApproval;
  readonly signal: AbortSignal;
}

function parseCommand(args: readonly string[]) {
  try {
    const { values, positionals, tokens } = parseArgs({
      args: [...args],
      tokens: true,
      options: { task: { type: "string" }, mode: { type: "string" }, registry: { type: "string" }, help: { type: "boolean", short: "h" } },
      allowPositionals: true,
    });
    const flags = tokens.filter(token => token.kind === "option").map(token => token.name);
    if (new Set(flags).size !== flags.length) return { kind: "invalid" } as const;
    const [verb, harness] = positionals;
    const supported = verb === "run" || verb === "install";
    const named = supported && harness && positionals.length === 2;
    if (values.help && values.mode === undefined && values.task === undefined && values.registry === undefined && (named || positionals.length === 0 ||
        positionals.length === 1 && supported)) return { kind: "help" } as const;
    if (named && verb === "install" && values.mode === undefined && values.task === undefined && !values.help && values.registry?.trim() !== "") {
      return { kind: "install", harness, registry: values.registry } as const;
    }
    const task = values.task?.trim();
    if (named && verb === "run" && task && !values.help && values.registry === undefined) {
      return { kind: "run", harness, task, mode: values.mode } as const;
    }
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
    info('Expected arcbase install <name> or arcbase run <name> [--mode <mode>] --task "Describe the task". Supply each option once. Use --help for configuration.');
    return 2;
  }
  if (signal.aborted) {
    info("Task cancelled.");
    return 130;
  }
  if (command.kind === "install") {
    try {
      const name = command.harness;
      const { version, installed } = await installHarness(options.workspace, name, signal, command.registry);
      info(installed ? `Installed ${name} ${version} in .arcbase/harness/${name}.` : `${name} ${version} is already installed.`);
      return 0;
    } catch (error) {
      info(signal.aborted ? "Installation cancelled." : error instanceof HarnessInstallationError ? error.message :
        "Could not install the harness.");
      return signal.aborted ? 130 : error instanceof HarnessInstallationError ? error.exitCode : 1;
    }
  }

  let harness;
  try {
    harness = await loadInstalledHarness(options.workspace, command.harness);
  } catch (error) {
    info(error instanceof HarnessInstallationError ? error.message : "Could not read the installed harness.");
    return error instanceof HarnessInstallationError ? error.exitCode : 1;
  }
  const created = createSession(harness, command.mode, {
    capabilities: new Set(["tool-calling", "sandbox", "policy-enforcement", "verification", "prompt-caching"]),
    isReadOnlyTool,
  });
  if (!created.success) {
    info(`Loaded ${harness.manifest.id}, but could not start the session (${created.error.code}).`);
    return 1;
  }

  const session = created.data;
  const cancel = () => session.task.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  let worktree: TaskWorktree | undefined;
  let keepForReview = false;
  try {
    const checks = sessionChecks(session);
    if (session.readOnly && checks.some(check => check.required)) {
      info("Read-only mode cannot execute required command checks. Select a writable mode with --mode.");
      return 1;
    }
    const needsSandbox = harness.manifest.requires.capabilities.includes("sandbox") ||
      !session.readOnly && (checks.length > 0 || session.tools.some(tool => tool.id === "bash" || tool.id === "test"));
    let backends: RunBackends;
    try {
      backends = await options.configure(needsSandbox);
      if (needsSandbox && !backends.sandbox) throw new RunConfigurationError("This harness requires a sandbox.");
    } catch (error) {
      info(signal.aborted ? "Task cancelled." : error instanceof RunConfigurationError ? error.message :
        "Could not configure the model provider and Docker sandbox. See --help.");
      return signal.aborted ? 130 : 1;
    }

    if (signal.aborted) {
      info("Task cancelled.");
      return 130;
    }
    const loopOptions = {
      ...(backends.sandbox && { sandbox: backends.sandbox }),
      ...(options.requestApproval && { requestApproval: options.requestApproval }),
    };
    if (session.readOnly) {
      const report = await runReadOnlyTask(session, options.workspace, backends.provider, { task: command.task }, loopOptions);
      if (signal.aborted) {
        info("Task cancelled.");
        return 130;
      }
      if (!report.success) {
        info(`Task stopped (${report.error}).`);
        return 1;
      }
      output(report.text.trim() + "\n");
      return 0;
    }
    try {
      worktree = await createTaskWorktree(options.workspace, session);
    } catch {
      info(signal.aborted ? "Task cancelled." : "Could not create a task worktree. Run from a repository root with a commit and resolve any Git index conflicts.");
      return signal.aborted ? 130 : 1;
    }
    const result = await runAgentLoop(session, worktree, backends.provider, { task: command.task }, loopOptions);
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
    if (result.verification.results.length) {
      info(`Verification — ${result.verification.results.map(check => check.id + " " + check.status).join(", ")}`);
    }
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
