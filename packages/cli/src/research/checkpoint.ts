import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { sensitive } from "./safety.js";

function checkpointPath(path: string, root: string) {
  if (!isAbsolute(path) || !path.endsWith(".jsonl")) throw new Error("Expected an absolute JSONL path.");
  const resolved = join(realpathSync(dirname(path)), basename(path));
  const location = relative(root, resolved);
  if (!isAbsolute(location) && !location.startsWith(".." + sep)) throw new Error("Store checkpoints outside the workspace.");
  return resolved;
}

export function researchCheckpoint(workspace: string, mode: string, notes: Map<string, string>) {
  const source = process.env.ARCBASE_RESEARCH_RESUME;
  const destination = process.env.ARCBASE_RESEARCH_CHECKPOINT;
  if (!source && !destination) return;

  const root = realpathSync(workspace);
  const scope = createHash("sha256").update(JSON.stringify([root, mode])).digest("hex");
  if (source) {
    const file = openSync(checkpointPath(realpathSync(source), root), "r");
    try {
      const stat = fstatSync(file);
      if (!stat.isFile() || stat.size > 512000) throw new Error("Invalid checkpoint.");
      const lines = readFileSync(file, "utf8").trim().split("\n");
      const last = JSON.parse(lines.at(-1)!);
      if (last.scope !== scope || !Array.isArray(last.notes) || last.notes.length > 8) throw new Error("Invalid checkpoint.");
      for (const pair of last.notes) {
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" ||
            !/^[a-z0-9_-]{1,24}$/.test(pair[0]) || typeof pair[1] !== "string" || pair[1].length > 240 ||
            sensitive(pair[0]) || sensitive(pair[1])) {
          throw new Error("Invalid checkpoint note.");
        }
        notes.set(pair[0], pair[1]);
      }
    } finally {
      closeSync(file);
    }
  }
  if (!destination) return;

  const file = openSync(checkpointPath(destination, root), "wx", 0o600);
  function record(tool: string, status: string) {
    const event = { scope, time: new Date().toISOString(), tool, status, notes: [...notes] };
    writeSync(file, JSON.stringify(event) + "\n");
  }
  return { record, close: () => closeSync(file) };
}
