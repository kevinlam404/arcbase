export const RULE_CATEGORIES = [
    "mandatory",
    "architectural",
    "recommendation",
] as const;

export type RuleCategory = (typeof RULE_CATEGORIES)[number];