import type { ModelPricing } from "./provider.js";

export const costUnitsPerUsd = 1_000_000_000_000;
const costUnitsPerTokenPerUsdPerMillion = costUnitsPerUsd / 1_000_000;

export function costLimit(usd: number): bigint | undefined {
  const units = Math.floor(usd * costUnitsPerUsd);
  return Number.isSafeInteger(units) && units >= 0 ? BigInt(units) : undefined;
}

export function modelCost(pricing: ModelPricing | undefined) {
  if (!pricing || typeof pricing.maxInputUsdPerMillion !== "number" || typeof pricing.maxOutputUsdPerMillion !== "number") {
    return undefined;
  }
  const input = Math.ceil(pricing.maxInputUsdPerMillion * costUnitsPerTokenPerUsdPerMillion);
  const output = Math.ceil(pricing.maxOutputUsdPerMillion * costUnitsPerTokenPerUsdPerMillion);
  if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output) ||
      pricing.maxInputUsdPerMillion < 0 || pricing.maxOutputUsdPerMillion < 0) return undefined;
  const inputRate = BigInt(input);
  const outputRate = BigInt(output);
  return (inputTokens: number, outputTokens: number) => BigInt(inputTokens) * inputRate + BigInt(outputTokens) * outputRate;
}
