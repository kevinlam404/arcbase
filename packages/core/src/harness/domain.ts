export interface HarnessMode {
  readonly description: string;
  readonly tools: readonly string[];
  readonly readOnly: boolean;
  readonly prompt?: string;
}

export interface HarnessWorkflow {
  readonly stages: readonly string[];
}

export interface HarnessOutput {
  readonly finalReport: readonly string[];
  readonly verbosity: "concise" | "standard" | "detailed";
}

export interface HarnessDomain {
  readonly id: string;
  readonly name: string;
  readonly description: string;

  readonly principles: readonly string[];

  readonly defaultMode: string;
  readonly modes: Readonly<Record<string, HarnessMode>>;
  readonly workflow: HarnessWorkflow;
  readonly output: HarnessOutput;

  readonly packages: readonly string[];
  readonly skills: readonly string[];
}
