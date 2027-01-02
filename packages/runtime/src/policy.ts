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
  if (!tool?.enabled || (session.readOnly && !session.permitsReadOnlyTool(tool))) return "deny";
  const registered = tool.type === "native" && session.toolRegistry?.get(toolId);
  const requested = registered && registered.actions !== actions ? [...registered.actions, ...actions] : actions;
  return matchPolicy(session, toolId, tool.group, requested, true);
}

export function evaluateVerificationPolicy(
  session: HarnessSession,
  toolId: string,
  actions: readonly string[],
): PolicyEffect {
  if (session.readOnly || actions.length !== 1) return "deny";
  const tool = session.harness.tools.find(tool => tool.id === toolId);
  return matchPolicy(session, toolId, tool?.group, actions, false);
}

function matchPolicy(
  session: HarnessSession,
  toolId: string,
  group: string | undefined,
  actions: readonly string[],
  requireToolGrant: boolean,
): PolicyEffect {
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
      const id = target.type === "tool" ? toolId : group;
      if (target.id !== id) continue;
      toolMatched = true;
    }

    decision = stricterEffect(decision, effect);
    if (decision === "deny") return decision;
  }

  if ((requireToolGrant && !toolMatched) || matched.size !== requested.size) return defaultEffect;

  return decision;
}
