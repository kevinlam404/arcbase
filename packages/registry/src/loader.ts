import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type { EngineeringRule, LoadedPackage, PackageManifest } from "@arcbase/core";
import {
  isValidPackageId,
  isValidRuleId,
  parseYaml,
  validateManifest,
  validateRule,
} from "@arcbase/validator";
import type { RegistryResult } from "./errors.js";

const MAX_FILE_SIZE = 1024 * 1024;
const MAX_RULES_PER_LOAD = 256;

async function readRegistryFile(
  root: string,
  segments: readonly string[],
  missingCode: "PACKAGE_NOT_FOUND" | "RULE_NOT_FOUND",
): Promise<RegistryResult<string>> {
  const parts = [...segments];
  const path = parts.join("/");

  if (
    !parts.length ||
    parts.some(part => !part || part === "." || part === ".." || /[\\/:\0]/.test(part))
  ) {
    return {
      success: false,
      error: {
        code: "UNSAFE_PATH",
        message: "Invalid registry path segment.",
        path,
      },
    };
  }

  try {
    const base = await realpath(root);
    let current = base;

    for (const segment of parts) {
      current = join(current, segment);

      const stats = await lstat(current);

      if (stats.isSymbolicLink()) {
        return {
          success: false,
          error: {
            code: "UNSAFE_PATH",
            message: "Symbolic links are not allowed.",
            path,
          },
        };
      }
    }

    const resolved = await realpath(current);
    const destination = relative(base, resolved);

    if (
      destination === ".." ||
      destination.startsWith(`..${sep}`) ||
      isAbsolute(destination)
    ) {
      return {
        success: false,
        error: {
          code: "UNSAFE_PATH",
          message: "Path escapes the registry directory.",
          path,
        },
      };
    }

    const stats = await lstat(resolved);

    if (!stats.isFile()) {
      return {
        success: false,
        error: {
          code: "FILE_READ_ERROR",
          message: "Expected a regular file.",
          path,
        },
      };
    }

    const file = await open(resolved, "r");

    try {
      const { size } = await file.stat();
      const buffer = Buffer.alloc(Math.min(size, MAX_FILE_SIZE) + 1);
      let offset = 0;

      while (offset < buffer.length) {
        const { bytesRead } = await file.read(
          buffer,
          offset,
          buffer.length - offset,
          offset,
        );

        if (bytesRead === 0) break;

        offset += bytesRead;
      }

      if (offset > MAX_FILE_SIZE) {
        return {
          success: false,
          error: {
            code: "FILE_TOO_LARGE",
            message: "Registry file exceeds the 1 MiB limit.",
            path,
          },
        };
      }

      if (offset !== size) {
        return {
          success: false,
          error: {
            code: "FILE_READ_ERROR",
            message: "File size changed while reading. Retry the operation.",
            path,
          },
        };
      }

      return {
        success: true,
        data: buffer.toString("utf8", 0, offset),
      };
    } finally {
      await file.close();
    }
  } catch (error) {
    const missing =
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT";

    return {
      success: false,
      error: {
        code: missing ? missingCode : "FILE_READ_ERROR",
        message: missing
          ? "Registry file not found."
          : "Unable to read registry file.",
        path,
      },
    };
  }
}

export async function loadManifest(
  root: string,
  packageId: string,
): Promise<RegistryResult<PackageManifest>> {
  if (!isValidPackageId(packageId)) {
    return {
      success: false,
      error: {
        code: "INVALID_PACKAGE_ID",
        message: "Invalid package identifier.",
        path: packageId,
      },
    };
  }

  const segments = [...packageId.split("/"), "manifest.yaml"];
  const path = segments.join("/");

  const file = await readRegistryFile(root, segments, "PACKAGE_NOT_FOUND");

  if (!file.success) {
    return file;
  }

  const parsed = parseYaml(file.data);

  if (!parsed.success) {
    return {
      success: false,
      error: {
        code: "INVALID_MANIFEST",
        message: "Failed to parse package manifest.",
        path,
        details: parsed.errors,
      },
    };
  }

  const manifest = validateManifest(parsed.data);

  if (!manifest.success) {
    return {
      success: false,
      error: {
        code: "INVALID_MANIFEST",
        message: "Package manifest failed validation.",
        path,
        details: manifest.errors,
      },
    };
  }

  if (manifest.data.id !== packageId) {
    return {
      success: false,
      error: {
        code: "INVALID_MANIFEST",
        message: "Manifest ID does not match the requested package.",
        path,
      },
    };
  }

  return manifest;
}

export async function loadRule(
  root: string,
  packageId: string,
  ruleId: string,
): Promise<RegistryResult<EngineeringRule>> {
  if (!isValidRuleId(ruleId)) {
    return {
      success: false,
      error: {
        code: "INVALID_RULE_ID",
        message: "Invalid rule identifier.",
        path: ruleId,
      },
    };
  }

  const manifest = await loadManifest(root, packageId);
  if (!manifest.success) return manifest;

  if (!manifest.data.rules.includes(ruleId)) {
    return {
      success: false,
      error: {
        code: "RULE_NOT_FOUND",
        message: "Rule is not declared in the package manifest.",
        path: `${packageId}/rules/${ruleId}.yaml`,
      },
    };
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
    return {
      success: false,
      error: {
        code: "INVALID_RULE",
        message: parsed.success ? "Rule failed validation." : "Failed to parse rule.",
        path,
        details: rule.errors,
      },
    };
  }

  if (rule.data.id !== ruleId) {
    return {
      success: false,
      error: {
        code: "INVALID_RULE",
        message: "Rule ID does not match the requested rule.",
        path,
      },
    };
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
    return {
      success: false,
      error: {
        code: "REGISTRY_LIMIT_EXCEEDED",
        message: `A full package load supports up to ${MAX_RULES_PER_LOAD} rules.`,
        path: `${packageId}/manifest.yaml`,
      },
    };
  }

  const rules: EngineeringRule[] = [];
  for (const ruleId of manifest.data.rules) {
    const rule = await readDeclaredRule(root, packageId, ruleId);
    if (!rule.success) return rule;
    rules.push(rule.data);
  }

  return { success: true, data: { manifest: manifest.data, rules } };
}
