import { globSync } from "node:fs";
import { resolve } from "node:path";
import { run } from "node:test";
import { spec } from "node:test/reporters";

const files = globSync("tests/*.test.mjs");
if (!files.length) {
  console.error("No local tests found in tests/*.test.mjs. The test suite is excluded from Git. Use pnpm build for a build-only check.");
  process.exit(1);
}

process.exitCode = 1;
const suite = run({ files });
let passed = false;
suite.on("test:pass", ({ details, skip, todo, file, name }) => {
  if (details.type === "test" && !skip && !todo && file !== resolve(name)) passed = true;
});
suite.on("test:summary", summary => {
  if (summary.file || !summary.success) return;
  if (!passed) {
    console.error("No active tests passed. Check for empty, skipped or TODO-only test files.");
    return;
  }
  process.exitCode = 0;
});
suite.compose(spec).pipe(process.stdout);
