export const PACKAGE_TYPES = [
    "product",
    "architecture",
    "feature",
    "engineering",
    "stack",
] as const;

export type PackageType = (typeof PACKAGE_TYPES)[number];

