export const TOOL_TYPES = [
  "native",
  "mcp",
] as const;

export type ToolType = (typeof TOOL_TYPES)[number];

interface ToolDefinition {
  readonly id: string;
  readonly group: string;
  readonly enabled: boolean;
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

export function isFileReader(id: string): boolean {
  return fileReaders.has(id);
}

export function isReadOnlyTool(tool: HarnessTool): boolean {
  return tool.type === "native" && (isFileReader(tool.id) || tool.id === "context_search" || tool.id === "memory_read");
}
