import { createToolRegistry, type CommandSandbox, type ToolOutput, type ToolRegistration } from "@arcbase/runtime";
import { analysisTool } from "./analysis.js";
import { createEvidence } from "./evidence.js";
import { sensitive } from "./safety.js";
import { publicTools } from "./sources.js";

export function createResearch(sandbox: () => CommandSandbox | undefined, notes = new Map<string, string>()) {
  const { citations, documents, calculations, save, cite, readPage, validateReport, verifyReport, render } = createEvidence();
  const tools: ToolRegistration[] = [
    ...publicTools(save, sandbox),
    analysisTool(sandbox, (id, value) => citations.get(id)?.values.has(value) === true, calculations),
    {
      name: "notebook", readOnly: true,
      description: "Review session-only notes, open tasks and citations. Supply a slot and text to update a note, empty text to clear.",
      properties: { slot: { type: "string", pattern: "^[a-z0-9_-]{1,24}$" }, text: { type: "string", maxLength: 240 } },
      required: [],
      async execute({ slot, text }) {
        if (slot !== undefined || text !== undefined) {
          if (typeof slot !== "string" || typeof text !== "string" || sensitive(text) || sensitive(slot)) return "Invalid note.";
          if (!text) notes.delete(slot);
          else if (notes.size < 8 || notes.has(slot)) notes.set(slot, text);
          else return "Clear an existing note first.";
        }
        return { notes: Object.fromEntries(notes), citations: Array.from(citations.keys()), sources: Array.from(documents.keys()) };
      },
    },
    {
      name: "cite_passage", readOnly: true,
      reuse: {
        version: input => readPage.version(String(input.source)),
        accepts: output => typeof output === "object" && output !== null && "citation" in output,
      },
      description: "Copy a complete sentence (12–200 characters) from a read file or fetched source. Returns a citation ID and eligible report lines.",
      properties: { source: { type: "string", minLength: 1, maxLength: 512 }, passage: { type: "string", minLength: 12, maxLength: 200 } },
      async execute(input) {
        return cite(String(input.source), String(input.passage));
      },
    },
  ];

  function filterToolOutput(_tool: string, _input: unknown, output: ToolOutput): ToolOutput {
    if (sensitive(JSON.stringify(output))) return "Sensitive result withheld.";
    return output;
  }

  return { toolRegistry: createToolRegistry(tools), readPage, filterToolOutput, validateReport, verifyReport, render };
}
