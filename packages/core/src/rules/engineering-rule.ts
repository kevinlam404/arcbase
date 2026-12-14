import type { RuleCategory } from "./rule-category.js";
import type { RuleSeverity } from "./rule-severity.js";
import type { ResourceImpact } from "./resource-impact.js";
import type { RuleSource } from "./rule-source.js";
import type { RuleVerification } from "./rule-verification.js";
import type { Maturity } from "../shared/maturity.js";

export interface EngineeringRule {
  readonly id: string;
  readonly version: string;
  readonly title: string;
  readonly description: string;

  readonly category: RuleCategory;
  readonly severity: RuleSeverity;
  readonly maturity: Maturity;

  readonly principle: string;
  readonly rationale: string;

  readonly appliesWhen: readonly string[];
  readonly exceptions: readonly string[];
  readonly alternatives: readonly string[];

  readonly resourceImpact?: ResourceImpact;

  readonly securityImplications?: string;
  readonly reliabilityImplications?: string;

  readonly verification: readonly RuleVerification[];
  readonly sources: readonly RuleSource[];

  readonly tags: readonly string[];
}