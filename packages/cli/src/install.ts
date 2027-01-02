import { lstat, mkdir, mkdtemp, open, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { loadHarness, loadHarnessManifest, loadHarnessSource } from "@arcbase/registry";
import { isValidHarnessId } from "@arcbase/validator";

const bundledRegistry = fileURLToPath(new URL("./registry/", import.meta.url));
const receiptName = "install.json";
const receiptLimit = 1024;

export class HarnessInstallationError extends Error {
  constructor(message: string, readonly exitCode = 1) {
    super(message);
  }
}

function harnessId(name: string) {
  const id = "harness/" + name;
  if (!isValidHarnessId(id) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(name) || name.length > 255) {
    throw new HarnessInstallationError("Invalid harness name. Use --help for usage.", 2);
  }
  return id;
}

function unknownHarness(name: string) {
  return new HarnessInstallationError(`Unknown harness "${name}". Check the registry or use --help.`, 2);
}

function hasCode(error: unknown, code: string) {
  return error !== null && typeof error === "object" && "code" in error && error.code === code;
}

async function inspect(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

async function installationExists(root: string, id: string, createParents = false) {
  const registry = join(root, ".arcbase");
  const directory = join(registry, id);
  for (const path of [registry, dirname(directory), directory]) {
    if (createParents && path !== directory) {
      try {
        await mkdir(path, { mode: 0o700 });
      } catch (error) {
        if (!hasCode(error, "EEXIST")) throw error;
      }
    }
    const stat = await inspect(path);
    if (!stat) return false;
    if (!stat.isDirectory()) throw new HarnessInstallationError("Expected a real directory for the harness installation.");
  }
  return true;
}

function verificationCommands(execution: unknown, ids: ReadonlySet<string>) {
  if (!execution || typeof execution !== "object" || !("allowedCommands" in execution) ||
      !Array.isArray(execution.allowedCommands)) return undefined;
  return new Map(execution.allowedCommands.filter(command => ids.has(command.id)).map(command => [command.id, command]));
}

async function readInstalledHarness(root: string, id: string) {
  const registry = join(root, ".arcbase");
  const receipt = join(registry, id, receiptName);
  const stat = await inspect(receipt);
  const invalid = new HarnessInstallationError(`The ${id} installation has a missing or invalid install.json.`);
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size > receiptLimit) throw invalid;
  let record: unknown;
  try {
    const file = await open(receipt, "r");
    try {
      const opened = await file.stat();
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) throw invalid;
      const buffer = Buffer.alloc(receiptLimit + 1);
      const { bytesRead } = await file.read(buffer);
      if (bytesRead !== stat.size) throw invalid;
      record = JSON.parse(buffer.toString("utf8", 0, bytesRead));
    } finally {
      await file.close();
    }
  } catch {
    throw invalid;
  }
  if (!record || typeof record !== "object" || !("id" in record) || record.id !== id ||
      !("version" in record) || typeof record.version !== "string") throw invalid;
  const harness = await loadHarness(registry, id);
  if (!harness.success) {
    throw new HarnessInstallationError(`Could not load the installed ${id} (${harness.error.code}).`);
  }
  if (record.version !== harness.data.manifest.version) {
    throw new HarnessInstallationError(`The installed ${id} version differs from install.json.`);
  }
  const installed = harness.data;
  const bundled = await loadHarness(bundledRegistry, id);
  if (id === "harness/research" && installed.tools.some(tool => tool.id === "cite_passage") &&
      (!bundled.success || !isDeepStrictEqual(installed, bundled.data))) {
    throw new HarnessInstallationError("Bundled research tools require the original research configuration.");
  }
  if (!bundled.success || bundled.data.manifest.version !== installed.manifest.version ||
      bundled.data.domain.id !== installed.domain.id) return installed;

  const defaults = bundled.data;
  const optional = new Set(defaults.tools.filter(tool => tool.type === "native" && tool.optional).map(tool => tool.id));
  const tools = installed.tools.map(tool =>
    tool.type === "native" && tool.optional === undefined && optional.has(tool.id) ? { ...tool, optional: true } : tool);
  const { checks, scope } = installed.verification;
  if (scope !== undefined || defaults.verification.scope !== "writable" ||
      !isDeepStrictEqual(checks, defaults.verification.checks)) return { ...installed, tools };

  const ids = new Set(checks.map(check => check.commandId));
  const commands = verificationCommands(installed.guardrails.controls?.execution, ids);
  const original = verificationCommands(defaults.guardrails.controls?.execution, ids);
  const verification = commands?.size === ids.size && isDeepStrictEqual(commands, original)
    ? { checks, scope: defaults.verification.scope } : installed.verification;
  return { ...installed, tools, verification };
}

export async function loadInstalledHarness(workspace: string, name: string) {
  const id = harnessId(name);
  const root = await realpath(workspace);
  if (!await installationExists(root, id)) {
    const bundled = await loadHarnessManifest(bundledRegistry, id);
    if (!bundled.success && bundled.error.code === "HARNESS_NOT_FOUND") throw unknownHarness(name);
    throw new HarnessInstallationError(`Run arcbase install ${name} from the project root first.`);
  }
  return readInstalledHarness(root, id);
}

export async function readHarnessSource(source: string, name: string) {
  const id = harnessId(name);
  const result = await loadHarnessSource(source, id);
  if (!result.success) {
    if (result.error.code === "HARNESS_NOT_FOUND") throw unknownHarness(name);
    throw new HarnessInstallationError(`Could not validate ${id} (${result.error.code}).`);
  }
  return { manifest: result.data.harness.manifest, files: result.data.files };
}

export async function stageHarness(destination: string, source: Awaited<ReturnType<typeof readHarnessSource>>) {
  const directory = join(destination, source.manifest.id);
  for (const [filename, text] of source.files) {
    const path = join(directory, filename);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, text, { flag: "wx", mode: 0o600 });
  }
}

export async function installHarness(workspace: string, name: string, signal: AbortSignal, registry?: string) {
  const id = harnessId(name);
  signal.throwIfAborted();
  const root = await realpath(workspace);
  const source = registry === undefined ? bundledRegistry : resolve(root, registry);
  async function existingInstallation() {
    const installed = await readInstalledHarness(root, id);
    return { version: installed.manifest.version, installed: false };
  }
  if (await installationExists(root, id)) return existingInstallation();

  const bundle = await readHarnessSource(source, name);
  signal.throwIfAborted();
  if (await installationExists(root, id, true)) return existingInstallation();
  const directory = join(root, ".arcbase", id);
  const staging = await mkdtemp(join(dirname(directory), ".install-"));
  const staged = join(staging, id);
  try {
    const { version } = bundle.manifest;
    await stageHarness(staging, bundle);
    const receipt = JSON.stringify({ id, version }, null, 2) + "\n";
    if (Buffer.byteLength(receipt) > receiptLimit) throw new HarnessInstallationError("Installation receipt is too large.");
    await writeFile(join(staged, receiptName), receipt, { flag: "wx", mode: 0o600 });
    signal.throwIfAborted();
    if (await installationExists(root, id)) return await existingInstallation();
    signal.throwIfAborted();
    try {
      await rename(staged, directory);
    } catch (error) {
      if (!await installationExists(root, id)) throw error;
      return await existingInstallation();
    }
    return { version, installed: true };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
