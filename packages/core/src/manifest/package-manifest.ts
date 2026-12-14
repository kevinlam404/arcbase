import type { PackageType } from "./package-type.js";
import type { Maturity } from "../shared/maturity.js";
import type { PackageDependency } from "./package-dependency.js";
import type { PackageCompatibility } from "./package-compatibility.js";

export interface PackageManifest {
    readonly schemaVersion: string;
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly version: string;
    readonly type: PackageType;

    readonly maturity: Maturity;
    readonly dependencies: readonly PackageDependency[];
    readonly compatibility: readonly PackageCompatibility[];
    readonly conflicts: readonly string[];

    readonly rules: readonly string[];
    readonly skills: readonly string[];
    readonly validators: readonly string[];
}
