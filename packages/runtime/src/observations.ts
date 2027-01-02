import { isDeepStrictEqual } from "node:util";
import type { ToolHandler, ToolOutput, ToolResult } from "./execution.js";

export interface ObservationValidity {
  readonly current: (signal: AbortSignal) => Promise<boolean>;
  readonly accepts?: (output: ToolOutput) => boolean;
}

interface Observation {
  tool: string;
  handler: ToolHandler;
  input: unknown;
  data: ToolOutput;
  validity: ObservationValidity;
}

const hits = new WeakSet<ToolResult>();
const maxEntries = 32;
const maxEntryBytes = 64 * 1024;

export function reusedResult(result: ToolResult) {
  return hits.has(result);
}

export function createObservationStore() {
  const entries = new Set<Observation>();

  function find(tool: string, handler: ToolHandler, input: unknown) {
    for (const entry of entries) {
      if (entry.handler === handler && entry.tool === tool && isDeepStrictEqual(entry.input, input)) return entry;
    }
  }

  return {
    find,
    discard(entry: Observation) {
      entries.delete(entry);
    },
    hit(entry: Observation, result: ToolResult) {
      hits.add(result);
      if (entries.delete(entry)) entries.add(entry);
    },
    save(entry: Observation) {
      try {
        if (Buffer.byteLength(JSON.stringify([entry.input, entry.data])) > maxEntryBytes) return;
        if (entry.validity.accepts && entry.validity.accepts(structuredClone(entry.data)) !== true) return;
        const previous = find(entry.tool, entry.handler, entry.input);
        if (previous) entries.delete(previous);
        if (entries.size >= maxEntries) entries.delete(entries.values().next().value!);
        entries.add({ ...entry, input: structuredClone(entry.input), data: structuredClone(entry.data) });
      } catch {
        return;
      }
    },
  };
}
