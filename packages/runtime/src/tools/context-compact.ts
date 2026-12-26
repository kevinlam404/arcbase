import { ToolRequestError, type ToolHandler } from "../execution.js";
import type { HarnessSession } from "../session.js";
import { bindTool, defineTool } from "../tool-definitions.js";

export function createContextCompactTool(session: HarnessSession): ToolHandler {
  const toolId = "context_compact";
  const definition = defineTool(toolId, "Request a summary of older conversation turns for the next prompt.", {});
  const prepare: ToolHandler = input => {
    if (!session.context.canCompact) throw new ToolRequestError("TOOL_UNAVAILABLE");
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length) {
      throw new ToolRequestError("INVALID_INPUT");
    }
    return {
      actions: [],
      summary: "Request history compaction",
      async run(signal, recheckAccess) {
        signal.throwIfAborted();
        recheckAccess?.();
        if (!session.context.requestCompaction()) throw new ToolRequestError("TASK_BUSY");
        return { requested: true };
      },
    };
  };
  return bindTool(prepare, { session, toolId }, () => session.context.canCompact ? definition : undefined);
}
