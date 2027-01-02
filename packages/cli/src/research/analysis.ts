import type { CommandSandbox, ToolRegistration } from "@arcbase/runtime";
import { sensitive } from "./safety.js";
import { runIsolated } from "./sandbox.js";

const operations = ["sum", "difference", "product", "ratio", "mean", "percent", "double"];

function expression(operation: string, values: number[]) {
  const [a, b] = values;
  switch (operation) {
    case "sum": return values.join(" + ");
    case "product": return values.join(" * ");
    case "mean": return "(" + values.join(" + ") + ") / " + values.length;
    case "double": return values.length === 1 ? a + " * 2" : undefined;
    case "difference": return values.length === 2 ? a + " - " + b : undefined;
    case "ratio": return values.length === 2 && b ? a + " / " + b : undefined;
    case "percent": return values.length === 2 && b ? a + " / " + b + " * 100" : undefined;
  }
}

export function analysisTool(
  sandbox: () => CommandSandbox | undefined,
  hasValue: (id: string, value: number) => boolean,
  verified: Set<string>,
): ToolRegistration {
  const completed = new Map<string, { calculation: string; reportLine: string }>();
  return {
    name: "analyze_data", readOnly: true, awaitCleanup: true,
    description: 'For verified arithmetic omit code. Example: {"operation":"sum","operands":[{"citation":"S1","value":5},{"citation":"S2","value":8}]}. Return reportLine exactly. Code alone runs exploratory offline JavaScript.',
    properties: {
      code: { type: "string", minLength: 1, maxLength: 350 },
      operation: { type: "string", enum: operations },
      operands: { type: "array", minItems: 1, maxItems: 6, items: {
        type: "object", additionalProperties: false, required: ["citation", "value"],
        properties: { citation: { type: "string", pattern: "^S[0-9]+$" }, value: { type: "number" } },
      } },
    },
    required: [],
    permitsInput(input) {
      const preview = JSON.stringify(input);
      return preview.length <= 400 && !sensitive(preview);
    },
    async execute({ code, operation, operands }, signal) {
      if (typeof code === "string" && !operation && !operands) {
        const result = await runIsolated(sandbox(), new TextEncoder().encode(code), "analysis", signal);
        return result && !sensitive(result) ? { calculation: result } : "No safe result. Check your code and output size.";
      }
      if (code || !Array.isArray(operands) || typeof operation !== "string") return "Choose code or a cited calculation.";
      const ids = new Set<string>();
      const values: number[] = [];
      for (const { citation, value } of operands) {
        if (!hasValue(citation, value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) {
          return "Use numeric inputs from active citations.";
        }
        ids.add(citation);
        values.push(value);
      }
      const formula = expression(operation, values);
      if (!formula) return "Check operand count and avoid division by zero.";
      signal.throwIfAborted();
      const key = JSON.stringify([formula, ...ids]);
      const previous = completed.get(key);
      if (previous && verified.has(previous.reportLine)) return { ...previous };
      const program = new TextEncoder().encode("console.log(" + formula + ")");
      const output = await runIsolated(sandbox(), program, "analysis", signal);
      const value = Number(output?.trim());
      if (!output?.trim() || !Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) return "Invalid result.";
      const calculation = formula + " = " + value + (operation === "percent" ? "%" : "");
      const reportLine = calculation + Array.from(ids, id => " [" + id + "]").join("");
      verified.add(reportLine);
      completed.set(key, { calculation, reportLine });
      return { calculation, reportLine };
    },
  };
}
