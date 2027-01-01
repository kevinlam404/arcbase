export const VERIFICATION_TRIGGERS = [
  "after-edit",
  "after-change",
  "before-completion",
] as const;

export type VerificationTrigger = (typeof VERIFICATION_TRIGGERS)[number];

export interface VerificationCheck {
  readonly id: string;
  readonly commandId: string;
  readonly trigger: VerificationTrigger;
  readonly required: boolean;
}

export interface HarnessVerification {
  readonly scope?: "all" | "writable";
  readonly checks: readonly VerificationCheck[];
}
