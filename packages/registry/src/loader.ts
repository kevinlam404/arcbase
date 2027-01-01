import type {
  EngineeringRule,
  HarnessManifest,
  LoadedHarness,
  LoadedPackage,
  PackageManifest,
} from "@arcbase/core";
import {
  isValidHarnessId,
  isValidPackageId,
  type ValidationResult,
  validateHarnessComponents,
  validateHarnessManifest,
  isValidRuleId,
  parseYaml,
  validateManifest,
  validateRule,
} from "@arcbase/validator";
import { registryFailure, type RegistryResult } from "./errors.js";
import { readRegistryFile } from "./file.js";

const MAX_RULES_PER_LOAD = 256;

export async function loadManifest(
  root: string,
  packageId: string,
): Promise<RegistryResult<PackageManifest>> {
  if (!isValidPackageId(packageId)) {
    return registryFailure("INVALID_PACKAGE_ID", packageId, "Invalid package identifier.");
  }

  return readManifest(root, packageId, "PACKAGE_NOT_FOUND", validateManifest);
}

export async function loadHarnessManifest(
  root: string,
  id: string,
): Promise<RegistryResult<HarnessManifest>> {
  return readHarnessManifest(root, id);
}

function readHarnessManifest(root: string, id: string, files?: Map<string, string>) {
  if (!isValidHarnessId(id)) {
    return registryFailure("INVALID_HARNESS_ID", id, "Invalid harness identifier.");
  }

  return readManifest(root, id, "HARNESS_NOT_FOUND", validateHarnessManifest, files);
}

async function readManifest<T extends PackageManifest | HarnessManifest>(
  root: string,
  id: string,
  missingCode: "PACKAGE_NOT_FOUND" | "HARNESS_NOT_FOUND",
  validate: (data: unknown) => ValidationResult<T>,
  files?: Map<string, string>,
): Promise<RegistryResult<T>> {
  const segments = [...id.split("/"), "manifest.yaml"];
  const path = segments.join("/");
  const file = await readRegistryFile(root, segments, missingCode);
  if (!file.success) return file;

  const parsed = parseYaml(file.data);
  const manifest = parsed.success ? validate(parsed.data) : parsed;
  if (!manifest.success) {
    return registryFailure(
      "INVALID_MANIFEST",
      path,
      parsed.success ? "Manifest failed validation." : "Failed to parse manifest.",
      manifest.errors,
    );
  }

  if (manifest.data.id !== id) {
    return registryFailure("INVALID_MANIFEST", path, "Manifest ID does not match the requested directory.");
  }

  files?.set("manifest.yaml", file.data);
  return manifest;
}

export async function loadHarness(
  root: string,
  id: string,
): Promise<RegistryResult<LoadedHarness>> {
  return readHarness(root, id);
}

export async function loadHarnessSource(root: string, id: string) {
  const files = new Map<string, string>();
  const harness = await readHarness(root, id, files);
  if (!harness.success) return harness;
  return { success: true, data: { harness: harness.data, files } } as const;
}

async function readHarness(
  root: string,
  id: string,
  source?: Map<string, string>,
): Promise<RegistryResult<LoadedHarness>> {
  const manifest = await readHarnessManifest(root, id, source);
  if (!manifest.success) return manifest;

  const directory = id.split("/");
  const files = Object.entries(manifest.data.components);
  const documents: Record<string, unknown> = {};
  for (const [name, filename] of files) {
    const segments = [...directory, ...filename.split("/")];
    const file = await readRegistryFile(root, segments, "COMPONENT_NOT_FOUND");
    if (!file.success) return file;

    const parsed = parseYaml(file.data);
    if (!parsed.success) {
      return registryFailure("INVALID_COMPONENT", segments.join("/"), `Failed to parse ${name}.`, parsed.errors);
    }
    documents[name] = parsed.data;
    source?.set(filename, file.data);
  }

  const components = validateHarnessComponents(documents, id);
  if (!components.success) {
    const first = components.errors[0]?.path.split("/")[1];
    const file = files.find(([name]) => name === first);
    return registryFailure(
      "INVALID_COMPONENT",
      file ? `${id}/${file[1]}` : id,
      "Harness components failed validation.",
      components.errors,
    );
  }

  return { success: true, data: { manifest: manifest.data, ...components.data } };
}

export async function loadRule(
  root: string,
  packageId: string,
  ruleId: string,
): Promise<RegistryResult<EngineeringRule>> {
  if (!isValidRuleId(ruleId)) {
    return registryFailure("INVALID_RULE_ID", ruleId, "Invalid rule identifier.");
  }

  const manifest = await loadManifest(root, packageId);
  if (!manifest.success) return manifest;

  if (!manifest.data.rules.includes(ruleId)) {
    return registryFailure(
      "RULE_NOT_FOUND",
      `${packageId}/rules/${ruleId}.yaml`,
      "Rule is not declared in the package manifest.",
    );
  }

  return readDeclaredRule(root, packageId, ruleId);
}

async function readDeclaredRule(
  root: string,
  packageId: string,
  ruleId: string,
): Promise<RegistryResult<EngineeringRule>> {
  const segments = [...packageId.split("/"), "rules", `${ruleId}.yaml`];
  const path = segments.join("/");
  const file = await readRegistryFile(root, segments, "RULE_NOT_FOUND");
  if (!file.success) return file;

  const parsed = parseYaml(file.data);
  const rule = parsed.success ? validateRule(parsed.data) : parsed;
  if (!rule.success) {
    return registryFailure(
      "INVALID_RULE",
      path,
      parsed.success ? "Rule failed validation." : "Failed to parse rule.",
      rule.errors,
    );
  }

  if (rule.data.id !== ruleId) {
    return registryFailure("INVALID_RULE", path, "Rule ID does not match the requested rule.");
  }

  return rule;
}

export async function loadPackage(
  root: string,
  packageId: string,
): Promise<RegistryResult<LoadedPackage>> {
  const manifest = await loadManifest(root, packageId);
  if (!manifest.success) return manifest;

  if (manifest.data.rules.length > MAX_RULES_PER_LOAD) {
    return registryFailure(
      "REGISTRY_LIMIT_EXCEEDED",
      `${packageId}/manifest.yaml`,
      `A full package load supports up to ${MAX_RULES_PER_LOAD} rules.`,
    );
  }

  const rules: EngineeringRule[] = [];
  for (const ruleId of manifest.data.rules) {
    const rule = await readDeclaredRule(root, packageId, ruleId);
    if (!rule.success) return rule;
    rules.push(rule.data);
  }

  return { success: true, data: { manifest: manifest.data, rules } };
}
