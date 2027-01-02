export const TOOL_TYPES = [
  "native",
  "mcp",
] as const;

export type ToolType = (typeof TOOL_TYPES)[number];

export const TOOL_EXPOSURE_STRATEGIES = ["always", "adaptive", "on-demand"] as const;
export type ToolExposureStrategy = (typeof TOOL_EXPOSURE_STRATEGIES)[number];

export interface ToolExposure {
  readonly strategy: ToolExposureStrategy;
  readonly priority?: number;
}

interface ToolDefinition {
  readonly id: string;
  readonly group: string;
  readonly enabled: boolean;
  readonly exposure?: ToolExposure;
}

export interface NativeTool extends ToolDefinition {
  readonly type: "native";
  readonly optional?: boolean;
}

export interface McpTool extends ToolDefinition {
  readonly type: "mcp";
  readonly server: string;
}

export type HarnessTool = NativeTool | McpTool;

const fileReaders = new Set(["read", "list", "glob", "grep"]);
const otherReaders = new Set(["context_search", "memory_read"]);
const writableTools = new Set(["write", "edit", "bash", "test", "memory_write", "context_compact"]);

export function isFileReader(id: string): boolean {
  return fileReaders.has(id);
}

export function isReadOnlyTool(tool: HarnessTool, approvedReadOnly = false): boolean {
  return tool.type === "native" && (isFileReader(tool.id) || otherReaders.has(tool.id) ||
    (approvedReadOnly === true && !writableTools.has(tool.id)));
}

export function isBuiltinToolId(id: string): boolean {
  return id === "delegate" || isFileReader(id) || otherReaders.has(id) || writableTools.has(id);
}
