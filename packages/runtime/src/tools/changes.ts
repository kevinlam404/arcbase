import { ToolRequestError } from "../execution.js";

export interface ChangeLimits {
  readonly maxFileSizeBytes: number;
  readonly maxChangedLinesPerEdit: number;
  readonly maxDeletedLinesPerEdit: number;
  readonly maxChangedFilesPerTask: number;
}

function text(value: unknown, limit: number): string {
  if (typeof value !== "string" || value.includes("\0") || /\p{Surrogate}/u.test(value)) {
    throw new ToolRequestError("INVALID_INPUT");
  }
  if (Buffer.byteLength(value) > limit) throw new ToolRequestError("INPUT_TOO_LARGE");
  return value;
}

export function parseChange(tool: "write" | "edit", input: unknown, limit: number) {
  if (input && typeof input === "object") {
    if (tool === "write" && "content" in input) {
      return { tool, content: text(input.content, limit) } as const;
    }
    if (tool === "edit" && "oldText" in input && "newText" in input) {
      const oldText = text(input.oldText, limit);
      if (!oldText) throw new ToolRequestError("INVALID_INPUT");
      return { tool, oldText, newText: text(input.newText, limit) } as const;
    }
  }
  throw new ToolRequestError("INVALID_INPUT");
}

function countLineChanges(before: string, after: string, limit: number) {
  const lines = /[^\r\n]*(?:\r\n?|\n)|[^\r\n]+$/g;
  const original = before.match(lines) ?? [];
  const proposed = after.match(lines) ?? [];
  const delta = original.length - proposed.length;
  if (Math.abs(delta) > limit) throw new ToolRequestError("CHANGE_LIMIT");

  const furthest = new Map<number, number>([[1, 0]]);
  for (let distance = 0; distance <= limit; distance++) {
    for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
      const insertion = furthest.get(diagonal + 1) ?? -1;
      const deletion = (furthest.get(diagonal - 1) ?? -1) + 1;
      let x = Math.max(insertion, deletion);
      let y = x - diagonal;
      while (x < original.length && y < proposed.length && original[x] === proposed[y]) {
        x++;
        y++;
      }
      if (x >= original.length && y >= proposed.length) {
        return { added: (distance - delta) / 2, deleted: (distance + delta) / 2 };
      }
      furthest.set(diagonal, x);
    }
  }
  throw new ToolRequestError("CHANGE_LIMIT");
}

export function prepareChange(
  change: ReturnType<typeof parseChange>,
  original: string | null,
  limits: ChangeLimits,
) {
  if (original?.includes("\0")) throw new ToolRequestError("INVALID_INPUT");
  const before = original?.replace(/^\uFEFF/, "") ?? null;
  const hasBom = before !== original;
  let after: string;
  if (change.tool === "write") {
    after = hasBom && change.content.startsWith("\uFEFF")
      ? change.content.slice(1)
      : change.content;
  } else {
    if (before === null) throw new ToolRequestError("EDIT_NOT_FOUND");
    const { oldText, newText } = change;
    const start = before.indexOf(oldText);
    if (start < 0) throw new ToolRequestError("EDIT_NOT_FOUND");
    if (before.indexOf(oldText, start + 1) >= 0) throw new ToolRequestError("EDIT_AMBIGUOUS");
    after = before.slice(0, start) + newText + before.slice(start + oldText.length);
  }

  const content = hasBom ? "\uFEFF" + after : after;
  const bytes = Buffer.byteLength(content);
  if (bytes > limits.maxFileSizeBytes) throw new ToolRequestError("INPUT_TOO_LARGE");
  const changed = original !== content;
  const { added, deleted } = changed
    ? countLineChanges(before ?? "", after, limits.maxChangedLinesPerEdit)
    : { added: 0, deleted: 0 };
  if (deleted > limits.maxDeletedLinesPerEdit) throw new ToolRequestError("DELETION_LIMIT");

  return { content, changed, bytes, added, deleted };
}
