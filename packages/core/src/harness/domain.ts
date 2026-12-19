export interface HarnessDomain {
  readonly id: string;
  readonly name: string;
  readonly description: string;

  readonly responsibilities: readonly string[];
  readonly principles: readonly string[];

  readonly packages: readonly string[];
  readonly skills: readonly string[];
}