import { createInterface } from "node:readline/promises";
import { createDockerSandbox, createOpenAIProvider, type RequestApproval } from "@arcbase/runtime";
import { runCli } from "./run.js";

function terminalText(text: string) {
  return text.replaceAll("\r\n", "\n").replace(
    /[\x00-\x08\x0B-\x1F\x7F-\x9F]/g,
    value => "\\x" + value.charCodeAt(0).toString(16).padStart(2, "0"),
  );
}

function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error("Missing configuration.");
  return value;
}

function rate(name: string) {
  const value = Number(required(name));
  if (!Number.isFinite(value) || value <= 0 || !Number.isSafeInteger(Math.ceil(value * 1_000_000))) {
    throw new Error("Invalid token rate.");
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
      const provider = createOpenAIProvider({
        apiKey: required("OPENAI_API_KEY"),
        model: required("ARCBASE_MODEL"),
        pricing: {
          maxInputUsdPerMillion: rate("ARCBASE_INPUT_USD_PER_MILLION"),
          maxOutputUsdPerMillion: rate("ARCBASE_OUTPUT_USD_PER_MILLION"),
        },
      });
      const endpoint = process.env.ARCBASE_DOCKER_ENDPOINT?.trim();
      const sandbox = createDockerSandbox({
        dockerPath: required("ARCBASE_DOCKER_PATH"),
        image: required("ARCBASE_DOCKER_IMAGE"),
        ...(endpoint && { endpoint }),
      });
      await sandbox.checkAvailable(controller.signal);
      return { provider, sandbox };
    },
  });
} catch {
  process.stderr.write("arcbase could not finish the command.\n");
  process.exitCode = controller.signal.aborted ? 130 : 1;
} finally {
  process.removeListener("SIGINT", cancel);
}
