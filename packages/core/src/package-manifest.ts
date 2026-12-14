//manifest for yaml file 

import type { PackageType } from "./package-type.js";
import type { PackageMaturity } from "./package-maturity.js";
import type { PackageDependency } from "./package-dependency.js";
import type { PackageCompatibility } from "./package-compatibility.js";

//defines metadata and composition requirements of an arcbase knowledge package
export interface PackageManifest {
    //identifies and describes the package
    readonly schemaVersion: string;
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly version: string;
    readonly type: PackageType;

    //power resolver
    readonly maturity: PackageMaturity;
    readonly dependencies: PackageDependency[];
    readonly compatibility: PackageCompatibility[];
    readonly conflicts: readonly string[];

    //references knowledge and verification capabilities of the package
    readonly rules: readonly string[];
    readonly skills: readonly string[];
    readonly validators: readonly string[];
}