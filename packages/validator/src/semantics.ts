import semver from "semver";

import { PACKAGE_TYPES } from "@arcbase/core";

import type {
  PackageManifest,
  EngineeringRule,
} from "@arcbase/core";

import type { ValidationError } from "./errors.js";

const PACKAGE_ID_PATTERN =
  /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*\/[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

const RULE_ID_PATTERN =
  /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?:\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*)+$/;

const packageTypes = new Set<string>(PACKAGE_TYPES);

export function isValidPackageId(id: string): boolean {
  if (!PACKAGE_ID_PATTERN.test(id)) {
    return false;
  }

  return packageTypes.has(id.slice(0, id.indexOf("/")));
}

export function isValidHarnessId(id: string): boolean {
  return PACKAGE_ID_PATTERN.test(id) && id.startsWith("harness/");
}

export function isValidRuleId(id: string): boolean {
  return RULE_ID_PATTERN.test(id);
}

export function isValidVersion(version: string): boolean {
  return (
    version === version.trim() &&
    /^\d/.test(version) &&
    semver.valid(version) !== null
  );
}

export function isValidVersionRange(version: string): boolean {
  return version.trim().length > 0 && semver.validRange(version) !== null;
}

export function validateManifestSemantics(
  manifest: PackageManifest,
): ValidationError[] {
  const errors: ValidationError[] = [];

  if (!isValidPackageId(manifest.id)) {
    errors.push({
      path: "/id",
      message: "Invalid package identifier or unsupported package type.",
      keyword: "packageId",
    });
  } else if (!manifest.id.startsWith(`${manifest.type}/`)) {
    errors.push({
      path: "/id",
      message: "Package identifier must match its declared type.",
      keyword: "typeMismatch",
    });
  }

  if (!isValidVersion(manifest.version)) {
    errors.push({
      path: "/version",
      message: "Invalid semantic version.",
      keyword: "semver",
    });
  }

  for (const [index, id] of manifest.rules.entries()) {
    if (!isValidRuleId(id)) {
      errors.push({
        path: `/rules/${index}`,
        message: "Invalid rule identifier.",
        keyword: "ruleId",
      });
    }
  }

  for (const [index, id] of manifest.conflicts.entries()) {
    if (!isValidPackageId(id)) {
      errors.push({
        path: `/conflicts/${index}`,
        message: "Invalid conflicting package identifier.",
        keyword: "packageId",
      });
    }
  }

  for (const [index, { version }] of manifest.compatibility.entries()) {
    if (!isValidVersionRange(version)) {
      errors.push({
        path: `/compatibility/${index}/version`,
        message: "Invalid compatibility version range.",
        keyword: "versionRange",
      });
    }
  }

  return errors.concat(validateDependencies(manifest));
}

export function validateDependencies(
  manifest: Pick<PackageManifest, "id" | "dependencies">,
): ValidationError[] {
  const errors: ValidationError[] = [];
  const dependencies = new Set<string>();

  for (const [index, dependency] of manifest.dependencies.entries()) {
    const path = `/dependencies/${index}`;

    if (!isValidPackageId(dependency.id)) {
      errors.push({
        path: `${path}/id`,
        message: "Invalid dependency identifier or unsupported package type.",
        keyword: "packageId",
      });
    }

    if (dependency.id === manifest.id) {
      errors.push({
        path: `${path}/id`,
        message: "A package cannot depend on itself.",
        keyword: "selfDependency",
      });
    }

    if (dependencies.has(dependency.id)) {
      errors.push({
        path: `${path}/id`,
        message: `Duplicate dependency: ${dependency.id}.`,
        keyword: "duplicateDependency",
      });
    }

    dependencies.add(dependency.id);

    if (!isValidVersionRange(dependency.version)) {
      errors.push({
        path: `${path}/version`,
        message: "Invalid dependency version range.",
        keyword: "versionRange",
      });
    }
  }

  return errors;
}

export function validateRuleSemantics(
  rule: EngineeringRule,
): ValidationError[] {
  const errors: ValidationError[] = [];

  if (!isValidRuleId(rule.id)) {
    errors.push({
      path: "/id",
      message: "Invalid rule identifier.",
      keyword: "ruleId",
    });
  }

  if (!isValidVersion(rule.version)) {
    errors.push({
      path: "/version",
      message: "Invalid semantic version.",
      keyword: "semver",
    });
  }

  return errors;
}
