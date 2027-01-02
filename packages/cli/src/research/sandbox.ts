import { createHash } from "node:crypto";
import type { CommandSandbox, SandboxRequest } from "@arcbase/runtime";

export async function runIsolated(
  sandbox: CommandSandbox | undefined,
  input: Uint8Array<ArrayBuffer>,
  operation: "analysis" | "pdf",
  signal: AbortSignal,
) {
  const pdf = operation === "pdf";
  const path = pdf ? "source.pdf" : "analysis.mjs";
  const request: SandboxRequest = {
    command: "research." + operation,
    executable: pdf ? "pdftotext" : "node",
    args: pdf ? ["-f", "1", "-l", "12", path, "-"] : [path],
    workspaceAccess: "disposable-copy",
    deniedReadPaths: [],
    isolation: "required",
    network: "deny",
    elevatedPrivileges: false,
    inheritEnvironment: false,
    shell: false,
    commandTimeoutMs: 15000,
    maxConcurrentProcesses: 1,
    maxOutputBytes: pdf ? 65536 : 4096,
  };
  if (!sandbox?.supports(request)) throw new Error("Missing research sandbox.");
  signal.throwIfAborted();
  const digest = createHash("sha256").update(JSON.stringify([path, false, input.length])).update(input).digest("hex");
  const snapshot = { digest, entries: [{ path, executable: false, content: new Blob([input]) }] };
  const result = await sandbox.execute({ ...request, snapshot }, signal);
  signal.throwIfAborted();
  if (result.exitCode || !result.stdout.trim() || (!pdf && result.truncated)) return undefined;
  return result.stdout;
}
