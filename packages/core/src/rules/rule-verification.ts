export const VERIFICATION_METHODS = [
    "static-analysis",
    "unit-test",
    "integration-test",
    "benchmark",
    "profiling",
    "manual-review",
] as const;

export type VerificationMethod = (typeof VERIFICATION_METHODS)[number];

export interface RuleVerification {
    readonly method: VerificationMethod;
    readonly description: string;
    readonly validatorId?: string;
}
