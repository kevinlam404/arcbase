export { ToolRequestError } from "../execution.js";
export { restrictedPathMatcher } from "./paths.js";
export { claimProcessSlot, trackProcess } from "./process.js";

export interface SandboxRequest {
  readonly command: string;
  readonly executable: string;
  readonly args: readonly string[];
  readonly workspaceAccess: "disposable-copy";
  readonly deniedReadPaths: readonly string[];
  readonly isolation: "required";
  readonly network: "deny";
  readonly elevatedPrivileges: false;
  readonly inheritEnvironment: false;
  readonly shell: false;
  readonly commandTimeoutMs: number;
  readonly terminationGraceMs?: number;
  readonly maxConcurrentProcesses: number;
  readonly maxOutputBytes: number;
}

export interface SandboxEntry {
  readonly path: string;
  readonly executable: boolean;
  readonly content: Blob | null;
}

export interface SandboxSnapshot {
  readonly digest: string;
  readonly entries: readonly SandboxEntry[];
}

export interface SandboxResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
}

export interface SandboxProgress {
  readonly state: "creating" | "verifying" | "starting" | "running" | "terminating" | "forcing" | "cleaning";
  readonly termination?: "graceful" | "forced" | "already-stopped";
  readonly resourceName?: string;
  readonly resourceId?: string;
}

export interface CommandSandbox {
  readonly awaitCleanup?: boolean;
  supports(request: SandboxRequest): boolean;
  execute(
    request: SandboxRequest & { readonly snapshot: SandboxSnapshot },
    signal: AbortSignal,
    report?: (progress: SandboxProgress) => void,
  ): Promise<SandboxResult>;
}
