export const RULE_SEVERITIES = [
    "error",
    "warning",
    "info"
] as const;

export type RuleSeverity = (typeof RULE_SEVERITIES)[number];