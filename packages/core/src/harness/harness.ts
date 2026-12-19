import type { PackageDependency } from "../manifest/package-dependency.js";
import type { Maturity } from "../shared/maturity.js";
import type { HarnessContext } from "./context.js";
import type { HarnessDomain } from "./domain.js";
import type { HarnessGuardrails } from "./guardrails.js";
import type { HarnessMemory } from "./memory.js";
import type { HarnessTool } from "./tools.js";
import type { HarnessVerification } from "./verification.js";

export interface HarnessComponents {
  readonly domain: HarnessDomain;
  readonly tools: readonly HarnessTool[];
  readonly guardrails: HarnessGuardrails;
  readonly context: HarnessContext;
  readonly memory: HarnessMemory;
  readonly verification: HarnessVerification;
}

export interface HarnessRequirements {
  readonly runtime: string;
  readonly capabilities: readonly string[];
  readonly optionalCapabilities: readonly string[];
}

export interface HarnessManifest {
  readonly schemaVersion: "1.0";
  readonly id: string;
  readonly name: string;
  readonly type: "harness";
  readonly version: string;
  readonly maturity: Maturity;
  readonly license: string;
  readonly description: string;
  readonly components: Readonly<Record<keyof HarnessComponents, string>>;
  readonly requires: HarnessRequirements;
  readonly dependencies: readonly PackageDependency[];
  readonly tags: readonly string[];
}

export interface LoadedHarness extends HarnessComponents {
  readonly manifest: HarnessManifest;
}
