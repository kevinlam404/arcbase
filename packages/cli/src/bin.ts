import { createInterface } from "node:readline/promises";
import {
  createAnthropicProvider, createDockerSandbox, createGeminiProvider, createOpenAIProvider, type RequestApproval,
} from "@arcbase/runtime";
import { runCli, RunConfigurationError } from "./run.js";

const providers = {
  openai: { create: createOpenAIProvider, key: "OPENAI_API_KEY" },
  gemini: { create: createGeminiProvider, key: "GEMINI_API_KEY" },
  anthropic: { create: createAnthropicProvider, key: "ANTHROPIC_API_KEY" },
};

function terminalText(text: string) {
  return text.replaceAll("\r\n", "\n").replace(
    /[\x00-\x08\x0B-\x1F\x7F-\x9F]/g,
    value => "\\x" + value.charCodeAt(0).toString(16).padStart(2, "0"),
  );
}

function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new RunConfigurationError(`Set ${name} before running arcbase.`);
  return value;
}

function rate(name: string) {
  const value = Number(required(name));
  if (!Number.isFinite(value) || value <= 0 || !Number.isSafeInteger(Math.ceil(value * 1_000_000))) {
    throw new RunConfigurationError(`Set ${name} to a positive USD rate per million tokens.`);
  }
  return value;
}

const controller = new AbortController();
const cancel = () => controller.abort();
const requestApproval: RequestApproval = async request => {
  if (!process.stdin.isTTY || !process.stderr.isTTY || request.signal.aborted) return false;
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try {
    terminal.on("SIGINT", cancel);
    const answer = await terminal.question(
      terminalText(`Approve ${request.toolId} (${request.actions.join(", ")})?\n${request.summary}\nType yes to approve: `),
      { signal: request.signal },
    );
    return answer.trim().toLowerCase() === "yes";
  } catch {
    return false;
  } finally {
    terminal.close();
  }
};

process.on("SIGINT", cancel);
try {
  process.exitCode = await runCli(process.argv.slice(2), {
    workspace: process.cwd(),
    output: text => process.stdout.write(process.stdout.isTTY ? terminalText(text) : text),
    info: text => process.stderr.write(terminalText(text) + "\n"),
    signal: controller.signal,
    requestApproval,
    async configure() {
      const providerName = process.env.ARCBASE_PROVIDER?.trim() || "openai";
      if (providerName !== "openai" && providerName !== "gemini" && providerName !== "anthropic") {
        throw new RunConfigurationError("Set ARCBASE_PROVIDER to openai, gemini, or anthropic.");
      }
      const { create: createProvider, key } = providers[providerName];
      const modelOptions = {
        apiKey: required(key),
        model: required("ARCBASE_MODEL"),
        pricing: {
          maxInputUsdPerMillion: rate("ARCBASE_INPUT_USD_PER_MILLION"),
          maxOutputUsdPerMillion: rate("ARCBASE_OUTPUT_USD_PER_MILLION"),
        },
      };
      let provider;
      try {
        provider = createProvider(modelOptions);
      } catch {
        throw new RunConfigurationError(`Set ARCBASE_MODEL to a valid ${providerName} model ID.`);
      }
      const endpoint = process.env.ARCBASE_DOCKER_ENDPOINT?.trim();
      const sandboxOptions = {
        dockerPath: required("ARCBASE_DOCKER_PATH"),
        image: required("ARCBASE_DOCKER_IMAGE"),
        ...(endpoint && { endpoint }),
      };
      try {
        const sandbox = createDockerSandbox(sandboxOptions);
        await sandbox.checkAvailable(controller.signal);
        return { provider, sandbox };
      } catch {
        throw new RunConfigurationError("Could not open the configured Docker socket or find the selected Linux image.");
      }
    },
  });
} catch {
  process.stderr.write("arcbase could not finish the command.\n");
  process.exitCode = controller.signal.aborted ? 130 : 1;
} finally {
  process.removeListener("SIGINT", cancel);
}
