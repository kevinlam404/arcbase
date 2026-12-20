import type { PolicyEffect } from "@arcbase/core";
import type { HarnessSession } from "./session.js";

export function evaluatePolicy(
  session: HarnessSession,
  toolId: string,
  actions: readonly string[],
): PolicyEffect {
  const tool = session.tools.find(tool => tool.id === toolId);
  if (!tool?.enabled) return "deny";

  const { policies, defaultEffect } = session.harness.guardrails;
  const requested = new Set(actions);
  const matched = new Set<string>();
  let toolMatched = false;
  let needsApproval = false;

  for (const { target, effect } of policies) {
    if (target.type === "action") {
      if (!requested.has(target.id)) continue;
      matched.add(target.id);
    } else {
      const id = target.type === "tool" ? tool.id : tool.group;
      if (target.id !== id) continue;
      toolMatched = true;
    }

    if (effect === "deny") return "deny";
    if (effect === "require-approval") needsApproval = true;
  }

  if (!toolMatched || matched.size !== requested.size) return defaultEffect;

  return needsApproval ? "require-approval" : "allow";
}