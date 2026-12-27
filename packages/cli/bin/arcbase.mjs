#!/usr/bin/env node
import { existsSync } from "node:fs";

const entry = new URL("../dist/bin.js", import.meta.url);
if (existsSync(entry)) await import(entry.href);
else {
  process.stderr.write("Build arcbase with pnpm build before running the CLI.\n");
  process.exitCode = 1;
}
