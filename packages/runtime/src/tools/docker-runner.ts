import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { createInterface } from "node:readline";

const [expected, executable, ...args] = process.argv.slice(1);
const status = readFileSync("/proc/self/status", "utf8");
if (!expected || !executable || process.getuid?.() !== 1000 || process.getgid?.() !== 1000 ||
    !/^CapEff:\s+0+$/m.test(status) || !/^NoNewPrivs:\s+1$/m.test(status) ||
    !/^Seccomp:\s+2$/m.test(status) || Object.keys(networkInterfaces()).some(name => name !== "lo")) {
  process.exit(125);
}

const digest = createHash("sha256");
process.chdir("/workspace");
let complete = false;
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (line === "end") {
    complete = true;
    break;
  }
  const [path, executableFile, encoded]: [string, boolean, string | null] = JSON.parse(line);
  if (path.split("/").some(part => !part || part === "." || part === "..")) process.exit(125);
  if (encoded === null) {
    mkdirSync(path);
    digest.update(JSON.stringify([path, "directory"]));
  } else {
    const content = Buffer.from(encoded, "base64");
    writeFileSync(path, content, { flag: "wx", mode: executableFile ? 0o700 : 0o600 });
    digest.update(JSON.stringify([path, executableFile, content.length])).update(content);
  }
}
if (!complete || digest.digest("hex") !== expected) process.exit(125);

const child = spawn(executable, args, {
  env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", CI: "true", LANG: "C.UTF-8" },
  stdio: ["ignore", "pipe", "inherit"],
  shell: false,
});
child.once("error", () => process.exit(125));
child.once("spawn", () => {
  process.stdout.write("arcbase:started\n");
  child.stdout.pipe(process.stdout, { end: false });
});
child.once("close", code => {
  process.exitCode = code ?? 125;
});
