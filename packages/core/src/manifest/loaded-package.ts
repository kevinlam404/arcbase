import type { EngineeringRule } from "../rules/engineering-rule.js";
import type { PackageManifest } from "./package-manifest.js";

export interface LoadedPackage {
  readonly manifest: PackageManifest;
  readonly rules: readonly EngineeringRule[];
}
