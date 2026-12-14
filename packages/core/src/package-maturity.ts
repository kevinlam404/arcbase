//maturity of the engineering knowledege package in arcbase

export const PACKAGE_MATURITY = [
    "draft",
    "reviewed",
    "verified",
    "benchmarked",
    "production-evidence",
] as const;

export type PackageMaturity = (typeof PACKAGE_MATURITY)[number];

