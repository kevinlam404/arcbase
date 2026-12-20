import { isDeepStrictEqual } from "node:util";
import type { Result } from "@arcbase/core";
import { evaluatePolicy } from "./policy.js";
import type { HarnessSession } from "./session.js";

export type ToolOutput =
  | string
  | number
  | boolean
  | null
  | readonly ToolOutput[]
  | { readonly [key: string]: ToolOutput };

export interface PreparedCall {
  readonly actions: readonly string[];
  readonly summary: string;
  readonly run: () => Promise<ToolOutput>;
}

export type ToolHandler = (input: unknown) => PreparedCall;

export type RequestApproval = (request: {
  readonly toolId: string;
  readonly actions: readonly string[];
  readonly summary: string;
}) => Promise<boolean>;

export type ToolError =
  | "TOOL_CALL_LIMIT"
  | "FAILURE_LIMIT"
  | "TOOL_UNAVAILABLE"
  | "INVALID_INPUT"
  | "POLICY_DENIED"
  | "APPROVAL_REQUIRED"
  | "APPROVAL_REJECTED"
  | "APPROVAL_FAILED"
  | "EXECUTION_FAILED";

export type ToolResult =
  | (Result<ToolOutput, { error: ToolError }> & { readonly outputError?: never })
  | {
      readonly success: true;
      readonly data: null;
      readonly outputError: "OUTPUT_TOO_LARGE" | "INVALID_OUTPUT";
    };

function deliverOutput(data: ToolOutput, maxBytes: number): ToolResult {
  const invalid: ToolResult = { success: true, data: null, outputError: "INVALID_OUTPUT" };
  try {
    const output = typeof data === "string" ? data : JSON.stringify(data);
    if (output === undefined) return invalid;

    if (Buffer.byteLength(output, "utf8") > maxBytes) {
      return { success: true, data: null, outputError: "OUTPUT_TOO_LARGE" };
    }

    if (typeof data === "string") return { success: true, data };

    const snapshot: ToolOutput = JSON.parse(output);
    return isDeepStrictEqual(snapshot, data) ? { success: true, data: snapshot } : invalid;
  } catch {
    return invalid;
  }
}

export function createToolExecutor(
  session: HarnessSession,
  handlers: ReadonlyMap<string, ToolHandler>,
  requestApproval?: RequestApproval,
) {
  return async function executeTool(
    toolId: string,
    input: unknown,
  ): Promise<ToolResult> {
    const { usage } = session;
    const limits = session.harness.guardrails.resources;

    if (usage.toolCalls >= limits.maxToolCalls) {
      return { success: false, error: "TOOL_CALL_LIMIT" };
    }

    if (usage.consecutiveFailures >= limits.maxRepeatedFailures) {
      return { success: false, error: "FAILURE_LIMIT" };
    }

    usage.toolCalls++;

    const tool = session.tools.find(tool => tool.id === toolId);
    const prepare = handlers.get(toolId);

    if (!tool?.enabled || tool.type !== "native" || !prepare) {
      return { success: false, error: "TOOL_UNAVAILABLE" };
    }

    let call: PreparedCall;

    try {
      call = prepare(structuredClone(input));
    } catch {
      return { success: false, error: "INVALID_INPUT" };
    }

    const { summary } = call;
    const run = call.run.bind(call);
    const actions = Object.freeze([...call.actions]);
    const decision = evaluatePolicy(session, toolId, actions);

    if (decision === "deny") {
      return { success: false, error: "POLICY_DENIED" };
    }

    if (decision === "require-approval") {
      if (!requestApproval) {
        return { success: false, error: "APPROVAL_REQUIRED" };
      }

      try {
        const approved = await requestApproval({
          toolId,
          actions,
          summary,
        });

        if (approved !== true) {
          return { success: false, error: "APPROVAL_REJECTED" };
        }
      } catch {
        return { success: false, error: "APPROVAL_FAILED" };
      }

      if (handlers.get(toolId) !== prepare) {
        return { success: false, error: "TOOL_UNAVAILABLE" };
      }

      if (evaluatePolicy(session, toolId, actions) === "deny") {
        return { success: false, error: "POLICY_DENIED" };
      }

      if (usage.consecutiveFailures >= limits.maxRepeatedFailures) {
        return { success: false, error: "FAILURE_LIMIT" };
      }
    }

    let data: ToolOutput;
    try {
      data = await run();
    } catch {
      usage.consecutiveFailures++;
      return { success: false, error: "EXECUTION_FAILED" };
    }

    if (usage.consecutiveFailures < limits.maxRepeatedFailures) {
      usage.consecutiveFailures = 0;
    }

    return deliverOutput(data, limits.maxToolOutputBytes);
  };
}
