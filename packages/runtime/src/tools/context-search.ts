import { ToolRequestError, type ToolHandler, type ToolOutput } from "../execution.js";
import type { HarnessSession } from "../session.js";
import { bindTool, defineTool } from "../tool-definitions.js";

export function createContextSearchTool(session: HarnessSession): ToolHandler {
  const toolId = "context_search";
  const definition = defineTool(toolId, "Search the session catalog for matching references, summaries and project instructions.", {
    query: { type: "string", minLength: 1, maxLength: 512 },
    limit: { type: "integer", minimum: 1, maximum: 32 },
  }, ["query"]);
  const maxBytes = session.harness.guardrails.resources.maxToolOutputBytes;
  const prepare: ToolHandler = input => {
    if (!session.context.hasCatalog) throw new ToolRequestError("TOOL_UNAVAILABLE");
    if (!input || typeof input !== "object" || !("query" in input) ||
        Object.keys(input).some(key => key !== "query" && key !== "limit")) throw new ToolRequestError("INVALID_INPUT");
    const { query } = input;
    const limit = "limit" in input ? input.limit : 8;
    if (typeof query !== "string" || !query.trim() || query.length > 512 ||
        typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 32) {
      throw new ToolRequestError("INVALID_INPUT");
    }
    return {
      actions: [],
      summary: "Search session context",
      async run(_, recheckAccess) {
        recheckAccess?.();
        const result = await session.context.searchCatalog(query, limit);
        recheckAccess?.();
        if (!result.success) {
          if (result.error === "SENSITIVE_CONTEXT") throw new ToolRequestError("POLICY_DENIED");
          if (result.error === "TOKEN_COUNT_FAILED" || result.error === "TASK_BUSY" ||
              result.error === "INPUT_LIMIT" || result.error === "OUTPUT_LIMIT" || result.error === "CONTEXT_LIMIT") {
            throw new ToolRequestError(result.error);
          }
          throw new Error("Context retrieval failed.");
        }
        const matches: ToolOutput[] = [];
        function fits(item: ToolOutput) {
          const encoded = JSON.stringify([...matches, item]);
          if (Buffer.byteLength(encoded) > maxBytes) return false;
          try {
            return session.context.countTokens(encoded) <= session.context.maxToolOutputTokens;
          } catch {
            throw new ToolRequestError("TOKEN_COUNT_FAILED");
          }
        }
        for (const { sourceId, data } of result.matches) {
          const item = { sourceId, ...data };
          if (fits(item)) {
            matches.push(item);
          } else if (data.text !== undefined) {
            const reference = { sourceId, type: data.type, origin: data.origin, disclosure: "reference" };
            if (fits(reference)) matches.push(reference);
          }
        }
        if (result.matches.length && !matches.length) throw new ToolRequestError("OUTPUT_TOO_LARGE");
        return matches;
      },
    };
  };
  return bindTool(prepare, { session, toolId }, () => session.context.hasCatalog ? definition : undefined);
}
