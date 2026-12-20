import { readFileSync } from "node:fs";
import type { Ajv2020 } from "ajv/dist/2020.js";

const directory = new URL("../../../schemas/", import.meta.url);
const base = "https://arcbase.dev/schemas/";
const manifest = "manifest/package-manifest.schema.json";
const harnessManifest = "harness/manifest.schema.json";
const harnessComponents = "harness/components.schema.json";
const rule = "rules/engineering-rule.schema.json";

export const manifestId = base + manifest;
export const harnessManifestId = base + harnessManifest;
export const harnessComponentsId = base + harnessComponents;
export const ruleId = base + rule;

const paths = [
  "shared/maturity.schema.json",
  "manifest/package-type.schema.json",
  "manifest/package-dependency.schema.json",
  "manifest/package-compatibility.schema.json",
  manifest,
  harnessManifest,
  "harness/coding-controls.schema.json",
  harnessComponents,
  "rules/rule-category.schema.json",
  "rules/rule-severity.schema.json",
  "rules/verification-method.schema.json",
  "rules/resource-impact.schema.json",
  "rules/rule-source.schema.json",
  "rules/rule-verification.schema.json",
  rule,
];

export function registerSchemas(validator: Ajv2020): void {
  for (const path of paths) {
    try {
      const schema: unknown = JSON.parse(readFileSync(new URL(path, directory), "utf8"));
      const $id = base + path;
      if (!schema || typeof schema !== "object" || !("$id" in schema) || schema.$id !== $id) {
        throw new Error(`Expected $id ${$id}`);
      }
      validator.addSchema({ ...schema, $id });
    } catch (cause) {
      throw new Error(`Failed to register schema ${path}`, { cause });
    }
  }
}
