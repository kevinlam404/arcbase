import type { HarnessComponents, HarnessManifest } from "@arcbase/core";
import type { ValidationError } from "./errors.js";
import {
  isValidHarnessId,
  isValidPackageId,
  isValidVersion,
  isValidVersionRange,
  validateDependencies,
} from "./semantics.js";

export type HarnessDocuments = Omit<HarnessComponents, "tools" | "guardrails"> & {
  tools: { tools: HarnessComponents["tools"] };
  guardrails: HarnessComponents["guardrails"] & {
    controls?: { execution?: { allowedCommands?: readonly { id: string }[] } };
  };
};

export function validateHarnessManifestSemantics(manifest: HarnessManifest): ValidationError[] {
  const errors = validateDependencies(manifest);
  if (!isValidHarnessId(manifest.id)) {
    errors.push({ path: "/id", keyword: "harnessId", message: "Expected harness/<name>." });
  }
  if (!isValidVersion(manifest.version)) {
    errors.push({ path: "/version", keyword: "semver", message: "Invalid semantic version." });
  }
  if (!isValidVersionRange(manifest.requires.runtime)) {
    errors.push({ path: "/requires/runtime", keyword: "versionRange", message: "Invalid runtime range." });
  }

  const required = new Set(manifest.requires.capabilities);
  for (const [index, capability] of manifest.requires.optionalCapabilities.entries()) {
    if (required.has(capability)) {
      errors.push({
        path: `/requires/optionalCapabilities/${index}`,
        keyword: "capabilityConflict",
        message: `Already required: ${capability}.`,
      });
    }
  }

  const files = new Set(["manifest.yaml"]);
  for (const [key, file] of Object.entries(manifest.components)) {
    const path = file.toLowerCase();
    if (files.has(path)) {
      errors.push({
        path: `/components/${key}`,
        keyword: "duplicatePath",
        message: "Each component must have its own file.",
      });
    }
    files.add(path);
  }
  return errors;
}

const readOnlyCodingTools = new Set([
  "read", "list", "grep", "glob", "context_search", "memory_read",
]);

export function validateHarnessReferences(
  documents: HarnessDocuments,
  harnessId?: string,
): ValidationError[] {
  const { domain, tools: { tools }, guardrails, context, memory, verification } = documents;
  const errors: ValidationError[] = [];

  function invalid(path: string, message: string) {
    errors.push({ path, keyword: "reference", message });
  }

  function collectIds(path: string, entries: readonly { id: string }[]) {
    const ids = new Set<string>();
    for (const [index, { id }] of entries.entries()) {
      if (ids.has(id)) invalid(`${path}/${index}/id`, `Duplicate ID: ${id}.`);
      ids.add(id);
    }
    return ids;
  }

  const toolIds = collectIds("/tools/tools", tools);
  const enabled = new Map(tools.filter(tool => tool.enabled).map(tool => [tool.id, tool]));
  if (harnessId === "harness/coding" && domain.id !== "coding") {
    invalid("/domain/id", "The coding harness requires the coding domain.");
  }
  const groups = new Set(tools.map(tool => tool.group));
  if (!Object.hasOwn(domain.modes, domain.defaultMode)) {
    invalid("/domain/defaultMode", "Default mode is not defined.");
  }
  for (const [mode, config] of Object.entries(domain.modes)) {
    for (const [index, id] of config.tools.entries()) {
      const path = `/domain/modes/${mode}/tools/${index}`;
      const tool = enabled.get(id);
      if (!tool) {
        invalid(path, `Unknown or disabled tool: ${id}.`);
      } else if (domain.id === "coding" && config.readOnly &&
                 (tool.type !== "native" || !readOnlyCodingTools.has(id))) {
        invalid(path, `Tool is not read-only: ${id}.`);
      }
    }
  }
  for (const [index, id] of domain.packages.entries()) {
    if (!isValidPackageId(id)) invalid(`/domain/packages/${index}`, "Invalid package ID.");
  }

  collectIds("/guardrails/policies", guardrails.policies);
  for (const [index, { target }] of guardrails.policies.entries()) {
    if (target.type === "action") continue;
    const ids = target.type === "tool" ? toolIds : groups;
    if (!ids.has(target.id)) {
      invalid(`/guardrails/policies/${index}/target/id`, `Unknown ${target.type}: ${target.id}.`);
    }
  }

  const sources = collectIds("/context/sources", context.sources);
  for (const [index, id] of context.compaction.preserveSources.entries()) {
    if (!sources.has(id)) invalid(`/context/compaction/preserveSources/${index}`, "Unknown context source.");
  }
  const limits = guardrails.resources;
  if (context.reservedOutputTokens > limits.maxOutputTokens ||
      context.reservedOutputTokens >= limits.maxContextTokens) {
    invalid("/context/reservedOutputTokens", "Output reservation exceeds the available budget.");
  }

  const memorySources = new Set(context.sources.filter(s => s.layer === "memory").map(s => s.id));
  for (const [index, retrieval] of memory.retrieval.entries()) {
    if (!memorySources.has(retrieval.contextSourceId)) {
      invalid(`/memory/retrieval/${index}/contextSourceId`, "Expected a memory context source.");
    }
    if (!memory.scopes[retrieval.scope].enabled) {
      invalid(`/memory/retrieval/${index}/scope`, "Memory scope is disabled.");
    }
  }

  collectIds("/verification/checks", verification.checks);
  const commands = collectIds(
    "/guardrails/controls/execution/allowedCommands",
    guardrails.controls?.execution?.allowedCommands ?? [],
  );
  for (const [index, check] of verification.checks.entries()) {
    if (!commands.has(check.commandId)) {
      invalid(`/verification/checks/${index}/commandId`, `Command is not allowed: ${check.commandId}.`);
    }
  }
  return errors;
}
