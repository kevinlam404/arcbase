import type { PolicyEffect } from "@arcbase/core";
import type { HarnessSession } from "./session.js";

export function stricterEffect(current: PolicyEffect, next: PolicyEffect): PolicyEffect {
  if (current === "deny" || next === "deny") return "deny";
  if (current === "require-approval" || next === "require-approval") return "require-approval";
  return "allow";
}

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
  let decision: PolicyEffect = "allow";

  for (const { target, effect } of policies) {
    if (target.type === "action") {
      if (!requested.has(target.id)) continue;
      matched.add(target.id);
    } else {
      const id = target.type === "tool" ? tool.id : tool.group;
      if (target.id !== id) continue;
      toolMatched = true;
    }

    decision = stricterEffect(decision, effect);
    if (decision === "deny") return decision;
  }

  if (!toolMatched || matched.size !== requested.size) return defaultEffect;

  return decision;
}
