import { execFileSync, execSync } from "node:child_process";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverHarnesses } from "../packages/registry/dist/index.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const internalNames = ["core", "registry", "runtime", "sandbox-docker", "validator"];
const packages = await Promise.all(["cli", ...internalNames].map(async name => {
  const directory = join(root, "packages", name);
  return { directory, manifest: await readManifest(directory) };
}));
const [cli, ...bundled] = packages;
const bundledVersions = new Map(bundled.map(({ manifest }) => [manifest.name, manifest.version]));
const external = new Map();
const stage = await mkdtemp(join(tmpdir(), "arcbase-cli-pack-"));

async function readManifest(directory) {
  return JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
}

async function collectExternalVersions({ directory, manifest }) {
  for (const [name, specifier] of Object.entries(manifest.dependencies ?? {})) {
    if (specifier.startsWith("workspace:")) {
      if (!bundledVersions.has(name)) throw new Error(`Missing bundled package ${name}.`);
      continue;
    }
    const { version } = await readManifest(join(directory, "node_modules", name));
    const previous = external.get(name);
    if (previous && previous !== version) {
      throw new Error(`Standalone CLI packages resolve different versions of ${name}.`);
    }
    external.set(name, version);
  }
}

async function writeManifest(directory, manifest) {
  await writeFile(join(directory, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
}

try {
  for (const entry of packages) await collectExternalVersions(entry);
  for (const entry of bundled) {
    const { name, version, type, main, types, exports } = entry.manifest;
    const destination = join(stage, "node_modules", name);
    await mkdir(destination, { recursive: true });
    await cp(join(entry.directory, "dist"), join(destination, "dist"), { recursive: true });
    await writeManifest(destination, { name, version, type, main, types, exports });
  }

  const { name, version, description, license, type, bin, engines, files } = cli.manifest;
  await copyFile(join(root, "LICENSE"), join(stage, "LICENSE"));
  await cp(join(cli.directory, "bin"), join(stage, "bin"), { recursive: true });
  await cp(join(cli.directory, "dist"), join(stage, "dist"), { recursive: true });
  await writeManifest(stage, {
    name, version, description, license, type, bin, engines, files, private: true,
    dependencies: Object.fromEntries([...bundledVersions, ...external]),
    bundleDependencies: [...bundledVersions.keys()],
  });

  const args = ["pack", "--json", "--ignore-scripts"];
  const options = { cwd: stage, encoding: "utf8", maxBuffer: 4 * 1024 * 1024, windowsHide: true };
  const result = process.platform === "win32"
    ? execSync("npm pack --json --ignore-scripts", options)
    : execFileSync("npm", args, options);
  const [packed] = JSON.parse(result);
  if (!packed?.filename || basename(packed.filename) !== packed.filename || !packed.filename.endsWith(".tgz")) {
    throw new Error("npm pack did not produce the expected CLI archive.");
  }
  const archiveFiles = new Set(packed.files.map(file => file.path));
  const manifests = await discoverHarnesses(join(root, "registry"));
  if (!manifests.success || !manifests.data.length) throw new Error("Could not verify the harness registry.");
  for (const path of [
    "bin/arcbase.mjs",
    "LICENSE",
    ...manifests.data.flatMap(({ id, components }) =>
      ["manifest.yaml", ...Object.values(components)].map(file => `dist/registry/${id}/${file}`)),
    "node_modules/@arcbase/sandbox-docker/dist/docker-runner.js",
    "node_modules/@arcbase/sandbox-docker/dist/ownership.js",
    "node_modules/@arcbase/validator/dist/schemas/harness/manifest.schema.json",
    ...bundled.map(({ manifest }) => `node_modules/${manifest.name}/dist/index.js`),
  ]) {
    if (!archiveFiles.has(path)) throw new Error(`CLI archive is missing ${path}.`);
  }
  const output = join(root, "dist");
  await mkdir(output, { recursive: true });
  const archive = join(output, packed.filename);
  await copyFile(join(stage, packed.filename), archive);
  console.log(archive);
} finally {
  await rm(stage, { recursive: true, force: true });
}
