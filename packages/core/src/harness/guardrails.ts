export const POLICY_EFFECTS = ["allow", "deny", "require-approval"] as const;

export type PolicyEffect = (typeof POLICY_EFFECTS)[number];

export interface PolicyTarget {
  readonly type: "group" | "tool" | "action";
  readonly id: string;
}

export type GuardrailPolicy = {
  readonly id: string;
  readonly target: PolicyTarget;
} & (
  | { readonly effect: Exclude<PolicyEffect, "require-approval"> }
  | { readonly effect: "require-approval"; readonly approver: "owner" }
);

export interface ResourceLimits {
  readonly maxTurns: number;
  readonly maxToolCalls: number;
  readonly maxRepeatedFailures: number;
  readonly taskTimeoutMs: number;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  readonly maxContextTokens: number;
  readonly maxToolOutputBytes: number;
  readonly maxCostUsd?: number;
}

export interface HarnessGuardrails<Controls extends object = Record<string, unknown>> {
  readonly defaultEffect: "deny";
  readonly policies: readonly GuardrailPolicy[];
  readonly resources: ResourceLimits;
  readonly controls?: Readonly<Controls>;
}
