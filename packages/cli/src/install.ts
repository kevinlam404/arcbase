import { cp, lstat, mkdir, mkdtemp, open, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadHarness } from "@arcbase/registry";
import { requireGitWorkspaceRoot } from "@arcbase/runtime";

const codingId = "harness/coding";
const bundledCoding = fileURLToPath(new URL("./registry/harness/coding/", import.meta.url));
const receiptName = "install.json";
const receiptLimit = 1024;
const missing = "Run arcbase install coding from the project root first.";

export class CodingInstallationError extends Error {}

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

async function installationDirectory(path: string, create: boolean) {
  if (create) {
    try {
      await mkdir(path, { mode: 0o700 });
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
    }
  }
  const stat = await inspect(path);
  if (!stat) throw new CodingInstallationError(missing);
  if (!stat.isDirectory()) throw new CodingInstallationError("Expected a real directory for the coding harness installation.");
}

async function installationPaths(workspace: string, create: boolean) {
  const registry = join(workspace, ".arcbase");
  const harnesses = join(registry, "harness");
  await installationDirectory(registry, create);
  await installationDirectory(harnesses, create);
  return { registry, harnesses, directory: join(harnesses, "coding") };
}

async function readInstalledCoding(registry: string, directory: string) {
  await installationDirectory(directory, false);
  const receipt = join(directory, receiptName);
  const stat = await inspect(receipt);
  if (!stat?.isFile() || stat.size > receiptLimit) {
    throw new CodingInstallationError("The coding harness installation has a missing or invalid install.json.");
  }
  let record: unknown;
  try {
    const file = await open(receipt, "r");
    try {
      const opened = await file.stat();
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error("Installation record changed.");
      const buffer = Buffer.alloc(receiptLimit + 1);
      const { bytesRead } = await file.read(buffer);
      if (bytesRead !== stat.size) throw new Error("Installation record changed.");
      record = JSON.parse(buffer.toString("utf8", 0, bytesRead));
    } finally {
      await file.close();
    }
  } catch {
    throw new CodingInstallationError("The coding harness installation has an invalid install.json.");
  }
  if (!record || typeof record !== "object" || !("id" in record) || record.id !== codingId ||
      !("version" in record) || typeof record.version !== "string") {
    throw new CodingInstallationError("The coding harness installation has an invalid install.json.");
  }
  const harness = await loadHarness(registry, codingId);
  if (!harness.success) {
    throw new CodingInstallationError(`Could not load the installed coding harness (${harness.error.code}).`);
  }
  if (record.version !== harness.data.manifest.version) {
    throw new CodingInstallationError("The installed coding harness version differs from install.json.");
  }
  return harness.data;
}

export async function loadInstalledCoding(workspace: string) {
  const { registry, directory } = await installationPaths(await realpath(workspace), false);
  return readInstalledCoding(registry, directory);
}

export async function installCoding(workspace: string, signal: AbortSignal) {
  let root: string;
  try {
    root = await requireGitWorkspaceRoot(workspace);
  } catch {
    throw new CodingInstallationError("Run arcbase install coding from the root of a Git repository.");
  }

  signal.throwIfAborted();
  const { registry, harnesses, directory } = await installationPaths(root, true);
  async function existingInstallation() {
    const installed = await readInstalledCoding(registry, directory);
    return { version: installed.manifest.version, installed: false };
  }
  if (await inspect(directory)) return existingInstallation();

  const staging = await mkdtemp(join(harnesses, ".coding-"));
  const stagedCoding = join(staging, "harness", "coding");
  try {
    await mkdir(dirname(stagedCoding));
    await cp(bundledCoding, stagedCoding, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
    const copy = await loadHarness(staging, codingId);
    if (!copy.success) {
      throw new CodingInstallationError(`Could not validate the bundled coding harness (${copy.error.code}).`);
    }
    const version = copy.data.manifest.version;
    await writeFile(join(stagedCoding, receiptName), JSON.stringify({ id: codingId, version }, null, 2) + "\n", {
      flag: "wx", mode: 0o600,
    });
    signal.throwIfAborted();
    await installationPaths(root, false);
    if (await inspect(directory)) return await existingInstallation();
    signal.throwIfAborted();
    try {
      await rename(stagedCoding, directory);
    } catch (error) {
      if (!await inspect(directory)) throw error;
      return await existingInstallation();
    }
    return { version, installed: true };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
