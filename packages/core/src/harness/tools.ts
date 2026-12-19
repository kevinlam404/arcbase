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
}

export interface McpTool extends ToolDefinition {
  readonly type: "mcp";
  readonly server: string;
}

export type HarnessTool = NativeTool | McpTool;
