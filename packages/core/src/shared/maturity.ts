export const MATURITIES = [
    "draft",
    "reviewed",
    "verified",
    "benchmarked",
    "production-evidenced",
] as const;

export type Maturity = (typeof MATURITIES)[number];

