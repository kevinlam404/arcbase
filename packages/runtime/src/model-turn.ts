import type { HistorySummary } from "./compaction.js";
import type { ContextReservation } from "./context.js";
import type { createToolExecutor } from "./execution.js";
import type { DynamicContextResult } from "./injection.js";
import { costLimit, costUnitsPerUsd, modelCost } from "./model/cost.js";
import {
  hasSensitiveModelInput, isRecord, readModelUsage, SensitiveModelInputError,
  type ModelProvider, type ModelProviderResult, type ModelReply, type ModelRequest,
} from "./model/provider.js";
import type { SystemInstructionResult } from "./prompt.js";
import type { RetrievalInput } from "./retrieval.js";
import type { HarnessSession } from "./session.js";
import { taskActivity } from "./task.js";
import { taskMetrics } from "./metrics.js";
import { toolPartReceipt, type ToolDefinitionResult, type ToolSelection } from "./tool-definitions.js";

export interface ModelTurnInput extends RetrievalInput {
  readonly toolSelection?: ToolSelection;
  readonly framingTokens?: number;
  readonly requiredToolCallIds?: readonly string[];
  readonly toolCallHistory?: ModelRequest["toolCallHistory"];
}

type PreparationFailure = Extract<ContextReservation | DynamicContextResult | SystemInstructionResult | ToolDefinitionResult, { success: false }>;
type ProviderFailure = Extract<ModelProviderResult, { success: false }>;

export type ModelTurnResult =
  | { readonly success: true; readonly data: ModelReply; readonly summaries: readonly HistorySummary[] }
  | PreparationFailure
  | ProviderFailure
  | { readonly success: false; readonly error: "TURN_LIMIT" | "COST_LIMIT" | "MODEL_COST_UNAVAILABLE" | "TOOL_UNAVAILABLE" };

interface ModelLedger {
  turns: number;
  cost: bigint | undefined;
  billingMismatch?: true;
}

const ledgers = new WeakMap<object, ModelLedger>();

export function modelTurnsUsed(session: HarnessSession) {
  return ledgers.get(taskActivity(session.task).budgetOwner)?.turns ?? 0;
}

function validReply(reply: ModelReply) {
  if (!reply || typeof reply.text !== "string" || !Array.isArray(reply.toolCalls)) return false;
  if (reply.status === "refused" || reply.status === "incomplete") return reply.toolCalls.length === 0;
  if (reply.status !== "completed" || (!reply.text.trim() && !reply.toolCalls.length)) return false;
  const ids = new Set<string>();
  for (const call of reply.toolCalls) {
    if (!call || typeof call.id !== "string" || !call.id.trim() || ids.has(call.id) ||
        typeof call.name !== "string" || !call.name.trim() || !isRecord(call.arguments)) return false;
    ids.add(call.id);
  }
  return true;
}

export async function runModelTurn(
  session: HarnessSession,
  executor: Pick<ReturnType<typeof createToolExecutor>, "assembleToolDefinitions">,
  provider: ModelProvider,
  input: ModelTurnInput,
): Promise<ModelTurnResult> {
  const { task } = session;
  const stopped = task.stopReason();
  if (stopped) return { success: false, error: stopped };
  const activity = taskActivity(task);
  if (activity.modelTurn || activity.active || activity.pending || activity.completion) {
    return { success: false, error: "TASK_BUSY" };
  }
  activity.modelTurn = true;
  try {
    let ledger = ledgers.get(activity.budgetOwner);
    if (!ledger) {
      ledger = { turns: 0, cost: 0n };
      ledgers.set(activity.budgetOwner, ledger);
    }
    return await performModelTurn(session, executor, provider, input, ledger);
  } finally {
    delete activity.modelTurn;
  }
}

async function performModelTurn(
  session: HarnessSession,
  executor: Pick<ReturnType<typeof createToolExecutor>, "assembleToolDefinitions">,
  provider: ModelProvider,
  input: ModelTurnInput,
  ledger: ModelLedger,
): Promise<ModelTurnResult> {
  const { context, task } = session;
  if (ledger.billingMismatch) return { success: false, error: "PROVIDER_BILLING_MISMATCH" };
  if (ledger.turns >= session.harness.guardrails.resources.maxTurns) return { success: false, error: "TURN_LIMIT" };
  const batch = await context.retrieve(input);
  if (!batch.success) return batch;
  const system = session.assembleSystemInstructions();
  if (!system.success) return system;
  const systemPart = system.data;
  const definitions = context.toolSource ? executor.assembleToolDefinitions(input.toolSelection) : undefined;
  if (definitions && !definitions.success) return definitions;
  const receipt = definitions && toolPartReceipt(definitions.data);
  if (definitions && !receipt) return { success: false, error: "INVALID_TOOL_SOURCE" };

  function stalePrompt(): PreparationFailure | undefined {
    if (receipt && !receipt.isCurrent(task)) return { success: false, error: "INVALID_TOOL_SOURCE" };
    const currentSystem = session.assembleSystemInstructions();
    if (!currentSystem.success) return currentSystem;
    if (currentSystem.data !== systemPart) return { success: false, error: "INVALID_SYSTEM_SOURCE" };
  }

  const parts = definitions ? [systemPart, definitions.data, ...batch.parts] : [systemPart, ...batch.parts];
  const plan = context.reserve(parts, input.framingTokens, input.requiredToolCallIds);
  if (!plan.success) return plan;
  let settled = false;
  let unconfirmedInput: number | undefined;
  const metrics = taskMetrics(session);
  let turn: ReturnType<typeof metrics.beginTurn> | undefined;
  let started = 0;
  try {
    const request: ModelRequest = Object.freeze({
      instructions: systemPart.text,
      input: Object.freeze(plan.parts.slice(definitions ? 2 : 1)),
      tools: receipt?.definitions ?? Object.freeze([]),
      ...(input.toolCallHistory?.length && { reporting: taskActivity(task).agentLoop === "reporting" }),
      maxOutputTokens: plan.maxOutputTokens,
      ...(plan.promptCache && { promptCacheKey: plan.promptCache.key }),
      ...(input.toolCallHistory && { toolCallHistory: Object.freeze([...input.toolCallHistory]) }),
    });
    if (hasSensitiveModelInput(request)) return { success: false, error: "SENSITIVE_CONTEXT" };
    const inputAllowance = context.usage.remainingInputTokens + plan.inputTokens;
    const contextWindow = plan.remainingContextTokens + plan.inputTokens + plan.maxOutputTokens;
    let inputForCharge = Math.min(inputAllowance, contextWindow - plan.maxOutputTokens);
    const { maxCostUsd } = session.harness.guardrails.resources;
    const cap = maxCostUsd === undefined ? undefined : costLimit(maxCostUsd);
    const rates = modelCost(provider.pricing);
    const priorCost = ledger.cost;
    let reservedCost: bigint | undefined;
    if (maxCostUsd !== undefined) {
      if (cap === 0n || (priorCost !== undefined && cap !== undefined && priorCost >= cap)) {
        return { success: false, error: "COST_LIMIT" };
      }
      if (cap === undefined || priorCost === undefined || !rates || !provider.countInputTokens) {
        return { success: false, error: "MODEL_COST_UNAVAILABLE" };
      }
      const billableLimit = provider.maxBillableTokensPerTurn;
      let minimumCost = rates(0, request.maxOutputTokens);
      if (billableLimit !== undefined) {
        if (!Number.isSafeInteger(billableLimit) || billableLimit <= request.maxOutputTokens) {
          return { success: false, error: "MODEL_COST_UNAVAILABLE" };
        }
        // A visible output limit may omit reasoning and tool calls. Reserve for the provider's whole window.
        const inputCost = rates(billableLimit, 0);
        const outputCost = rates(0, billableLimit);
        minimumCost = inputCost > outputCost ? inputCost : outputCost;
      }
      if (priorCost + minimumCost > cap) return { success: false, error: "COST_LIMIT" };
      let counted: number;
      const counting = performance.now();
      try {
        counted = await task.wait(signal => {
          metrics.countRequests++;
          return provider.countInputTokens!(request, signal);
        });
      } catch (error) {
        if (error instanceof SensitiveModelInputError) return { success: false, error: "SENSITIVE_CONTEXT" };
        return { success: false, error: task.stopReason() ?? "MODEL_COST_UNAVAILABLE" };
      } finally {
        metrics.countElapsedMs += performance.now() - counting;
      }
      const inputCount = readModelUsage(counted, 0, undefined);
      if (!inputCount || inputCount.inputTokens === 0) return { success: false, error: "MODEL_COST_UNAVAILABLE" };
      if (counted > inputAllowance) return { success: false, error: "INPUT_LIMIT" };
      if (counted + request.maxOutputTokens > contextWindow) return { success: false, error: "CONTEXT_LIMIT" };
      if (billableLimit !== undefined && counted + request.maxOutputTokens > billableLimit) {
        return { success: false, error: "CONTEXT_LIMIT" };
      }
      inputForCharge = counted;
      reservedCost = billableLimit === undefined ? rates(counted, request.maxOutputTokens) : minimumCost;
      if (priorCost + reservedCost > cap) return { success: false, error: "COST_LIMIT" };
      const stale = stalePrompt();
      if (stale) return stale;
    }
    const outcome = await task.wait(async signal => {
      turn = metrics.beginTurn(session, plan);
      started = performance.now();
      ledger.turns++;
      ledger.cost = priorCost !== undefined && reservedCost !== undefined ? priorCost + reservedCost : undefined;
      unconfirmedInput = inputForCharge;
      return provider.generate(request, signal);
    });
    if (outcome?.success !== true && outcome?.success !== false) return { success: false, error: "INVALID_MODEL_RESPONSE" };
    if (!outcome.success && outcome.error === "SENSITIVE_CONTEXT" && outcome.usage === undefined) {
      ledger.turns--;
      ledger.cost = priorCost;
      unconfirmedInput = undefined;
      return outcome;
    }
    if (!outcome.success && outcome.error === "PROVIDER_BILLING_MISMATCH") {
      ledger.billingMismatch = true;
      ledger.cost = undefined;
    }
    const reported = outcome.success ? outcome.data?.usage : outcome.usage;
    const usage = reported && readModelUsage(reported.inputTokens, reported.outputTokens, reported.cachedInputTokens);
    if (reported !== undefined && !usage) return { success: false, error: "INVALID_MODEL_RESPONSE" };
    if (usage) {
      if (turn) turn.usage = usage;
      if (!ledger.billingMismatch && priorCost !== undefined && rates) {
        const cost = rates(usage.inputTokens, usage.outputTokens);
        ledger.cost = priorCost + cost;
        if (turn) turn.costUpperBoundUsd = Number(cost) / costUnitsPerUsd;
      }
      try {
        plan.settle(usage);
        settled = true;
      } catch {
        return { success: false, error: "INVALID_MODEL_RESPONSE" };
      }
    }
    if (cap !== undefined && ledger.cost !== undefined && ledger.cost > cap) return { success: false, error: "COST_LIMIT" };
    if (!outcome.success) return outcome;
    if (!usage || !validReply(outcome.data)) return { success: false, error: "INVALID_MODEL_RESPONSE" };
    if (turn) turn.toolRequests = outcome.data.toolCalls.length;
    const availableTools = new Set(request.tools.map(tool => tool.name));
    for (const call of outcome.data.toolCalls) {
      metrics.tool(session, call.name).requested++;
      if (!availableTools.has(call.name)) metrics.unavailableRequests++;
    }
    if (usage.outputTokens > plan.maxOutputTokens) return { success: false, error: "OUTPUT_LIMIT" };
    if (usage.inputTokens > inputAllowance) return { success: false, error: "INPUT_LIMIT" };
    if (usage.inputTokens + usage.outputTokens > contextWindow) return { success: false, error: "CONTEXT_LIMIT" };
    const stale = stalePrompt();
    if (stale) return stale;
    if (outcome.data.toolCalls.some(call => !availableTools.has(call.name))) {
      return { success: false, error: taskActivity(task).agentLoop ? "TOOL_UNAVAILABLE" : "INVALID_MODEL_RESPONSE" };
    }
    return { success: true, data: { ...outcome.data, usage }, summaries: plan.summaries };
  } catch {
    return { success: false, error: task.stopReason() ?? "PROVIDER_REQUEST_FAILED" };
  } finally {
    if (turn) turn.elapsedMs = performance.now() - started;
    if (!settled) {
      if (unconfirmedInput === undefined) plan.release();
      else plan.chargeUnconfirmed(unconfirmedInput);
    }
  }
}
