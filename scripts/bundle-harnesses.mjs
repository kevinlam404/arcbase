import { rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { discoverHarnesses } from "../packages/registry/dist/index.js";
import { readHarnessSource, stageHarness } from "../packages/cli/dist/install.js";

const source = fileURLToPath(new URL("../registry/", import.meta.url));
const destination = fileURLToPath(new URL("../packages/cli/dist/registry/", import.meta.url));
const manifests = await discoverHarnesses(source);
if (!manifests.success) throw new Error(`Harness discovery failed (${manifests.error.code}).`);
if (!manifests.data.length) throw new Error("No harnesses found to bundle.");

await rm(destination, { recursive: true, force: true });
for (const manifest of manifests.data) {
  const bundle = await readHarnessSource(source, manifest.id.slice("harness/".length));
  await stageHarness(destination, bundle);
}
