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
  readonly state: "creating" | "verifying" | "starting" | "running" | "cleaning";
  readonly containerName?: string;
  readonly containerId?: string;
}

export interface CommandSandbox {
  supports(request: SandboxRequest): boolean;
  execute(
    request: SandboxRequest & { readonly snapshot: SandboxSnapshot },
    signal: AbortSignal,
    report?: (progress: SandboxProgress) => void,
  ): Promise<SandboxResult>;
}
