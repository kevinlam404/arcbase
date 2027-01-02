import { createHash } from "node:crypto";
import type { ContextReservation, TokenUsage } from "./context.js";
import type { ModelToolCall } from "./model/provider.js";
import type { HarnessSession } from "./session.js";
import { taskActivity } from "./task.js";

type PromptPlan = Extract<ContextReservation, { success: true }>;

function tokenBreakdown() {
  return { system: 0, tools: 0, domain: 0, environment: 0, memory: 0, task: 0, history: 0, toolResults: 0, framing: 0 };
}

function toolCounts() {
  return {
    requested: 0, repeatedArguments: 0, reused: 0, invalidated: 0, deferredToVerification: 0,
    attempts: 0, approvals: 0, executions: 0, verificationExecutions: 0, blocked: 0, failed: 0,
    elapsedMs: 0,
  };
}

export type ToolCounts = ReturnType<typeof toolCounts>;

interface TurnMetrics {
  delegated: boolean;
  estimated: ReturnType<typeof tokenBreakdown>;
  estimatedInputTokens: number;
  prunedTokens: number;
  compactedTokens: number;
  omittedParts: number;
  toolRequests: number;
  elapsedMs: number;
  usage?: TokenUsage;
  costUpperBoundUsd?: number;
}

const byTask = new WeakMap<object, TaskMetrics>();

class TaskMetrics {
  readonly tools = new Map<string, ToolCounts>();
  readonly turns: TurnMetrics[] = [];
  private readonly queries = new Set<string>();
  untrackedArguments = 0;
  countRequests = 0;
  countElapsedMs = 0;
  unavailableRequests = 0;
  reportRetries = 0;

  tool(session: HarnessSession, name: string) {
    const id = session.tools.some(tool => tool.id === name) ? name : "<unavailable>";
    let counts = this.tools.get(id);
    if (!counts) {
      counts = toolCounts();
      this.tools.set(id, counts);
    }
    return counts;
  }

  observeArguments(session: HarnessSession, call: ModelToolCall) {
    try {
      const encoded = JSON.stringify([call.name, call.arguments], (_, value) =>
        value && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
          : value);
      const key = createHash("sha256").update(encoded).digest("hex");
      if (this.queries.has(key)) this.tool(session, call.name).repeatedArguments++;
      else if (this.queries.size < session.harness.guardrails.resources.maxToolCalls) this.queries.add(key);
      else this.untrackedArguments++;
    } catch {
      this.untrackedArguments++;
    }
  }

  beginTurn(session: HarnessSession, plan: PromptPlan) {
    const estimated = tokenBreakdown();
    estimated.framing = plan.framingTokens;
    for (const part of plan.parts) {
      const source = session.harness.context.sources.find(item => item.id === part.sourceId);
      if (part.kind === "tool-result") estimated.toolResults += part.tokens;
      else if (source) estimated[source.layer] += part.tokens;
    }
    const turn: TurnMetrics = {
      delegated: taskActivity(session.task).budgetOwner !== session.task,
      estimated, estimatedInputTokens: plan.inputTokens, prunedTokens: plan.prunedTokens,
      compactedTokens: plan.compactedTokens, omittedParts: plan.omitted.length,
      toolRequests: 0, elapsedMs: 0,
    };
    this.turns.push(turn);
    return turn;
  }
}

export function taskMetrics(session: HarnessSession) {
  const owner = taskActivity(session.task).budgetOwner;
  let metrics = byTask.get(owner);
  if (!metrics) {
    metrics = new TaskMetrics();
    byTask.set(owner, metrics);
  }
  return metrics;
}

export function getRuntimeMetrics(session: HarnessSession) {
  const metrics = taskMetrics(session);
  const estimated = tokenBreakdown();
  const totals = toolCounts();
  const reported = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, unmeteredTurns: 0, unknownCacheTurns: 0 };
  let costUpperBoundUsd = 0;
  for (const turn of metrics.turns) {
    for (const key of Object.keys(estimated) as (keyof typeof estimated)[]) estimated[key] += turn.estimated[key];
    if (!turn.usage) reported.unmeteredTurns++;
    else {
      reported.inputTokens += turn.usage.inputTokens;
      reported.outputTokens += turn.usage.outputTokens;
      if (turn.usage.cachedInputTokens === undefined) reported.unknownCacheTurns++;
      else reported.cachedInputTokens += turn.usage.cachedInputTokens;
    }
    costUpperBoundUsd += turn.costUpperBoundUsd ?? 0;
  }
  for (const counts of metrics.tools.values()) {
    for (const key of Object.keys(totals) as (keyof ToolCounts)[]) totals[key] += counts[key];
  }
  return structuredClone({
    estimated, reported,
    costUpperBoundUsd: metrics.turns.every(turn => turn.costUpperBoundUsd !== undefined) ? costUpperBoundUsd : null,
    countRequests: metrics.countRequests, countElapsedMs: metrics.countElapsedMs,
    unavailableRequests: metrics.unavailableRequests, untrackedArguments: metrics.untrackedArguments,
    reportRetries: metrics.reportRetries,
    totals, tools: Object.fromEntries(metrics.tools), turns: metrics.turns,
  });
}

export type RuntimeMetrics = ReturnType<typeof getRuntimeMetrics>;
