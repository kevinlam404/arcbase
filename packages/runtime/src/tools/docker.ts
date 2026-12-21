import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual, promisify } from "node:util";
import { ToolRequestError } from "../execution.js";
import { claimProcessSlot, trackProcess } from "./process.js";
import type { CommandSandbox, SandboxProgress, SandboxRequest, SandboxSnapshot } from "./sandbox.js";

const docker = promisify(execFile);
const workspace = "rw,exec,nosuid,nodev,size=256m,uid=1000,gid=1000,mode=0700";
const temporary = "rw,noexec,nosuid,nodev,size=128m,mode=1777";
const user = "1000:1000";
const node = "/usr/local/bin/node";
const startedHeader = Buffer.from("arcbase:started\n");

async function* snapshotLines(snapshot: SandboxSnapshot, signal: AbortSignal) {
  for (const { path, executable, content } of snapshot.entries) {
    signal.throwIfAborted();
    const encoded = content ? Buffer.from(await content.arrayBuffer()).toString("base64") : null;
    yield JSON.stringify([path, executable, encoded]) + "\n";
  }
  yield "end\n";
}

function supports(request: SandboxRequest) {
  return request.workspaceAccess === "disposable-copy" && request.isolation === "required" &&
    request.network === "deny" && request.elevatedPrivileges === false &&
    request.inheritEnvironment === false && request.shell === false &&
    request.commandTimeoutMs > 0 && request.commandTimeoutMs <= 2147483647 &&
    (request.terminationGraceMs === undefined || (Number.isSafeInteger(request.terminationGraceMs) &&
      request.terminationGraceMs > 0 && request.terminationGraceMs <= 60000)) &&
    request.executable !== "git";
}

function verifyContainer(json: string, image: string, args: string[]) {
  const { HostConfig: host, Config: config, Image, Platform, Mounts, State } = JSON.parse(json);
  if (Platform !== "linux" || Image !== image || State.Status !== "created" ||
      config.User !== user || !isDeepStrictEqual(config.Entrypoint, [node]) || !isDeepStrictEqual(config.Cmd, args) ||
      config.WorkingDir !== "/" || config.OpenStdin !== true || config.Tty ||
      host.Init !== true || host.NetworkMode !== "none" || host.Privileged !== false || host.ReadonlyRootfs !== true ||
      !host.CapDrop?.includes("ALL") || host.CapAdd?.length || host.Binds?.length ||
      host.Devices?.length || host.DeviceRequests?.length || host.VolumesFrom?.length ||
      host.PidMode === "host" || host.IpcMode === "host" || host.UTSMode === "host" ||
      !host.SecurityOpt?.includes("no-new-privileges=true") || Object.keys(config.Volumes ?? {}).length ||
      !Array.isArray(Mounts) || Mounts.some(mount => mount.Type !== "tmpfs") ||
      host.Tmpfs?.["/workspace"] !== workspace || host.Tmpfs?.["/tmp"] !== temporary ||
      Object.keys(host.Tmpfs).length !== 2 || host.Memory !== 1073741824 || host.PidsLimit !== 128 ||
      host.NanoCpus !== 2000000000 || host.LogConfig?.Type !== "none") {
    throw new ToolRequestError("SANDBOX_UNAVAILABLE");
  }
}

export function createDockerSandbox({
  dockerPath, image,
  endpoint = process.platform === "win32" ? "npipe:////./pipe/dockerDesktopLinuxEngine" : "unix:///var/run/docker.sock",
}: { dockerPath: string; image: string; endpoint?: string }): CommandSandbox {
  if (!isAbsolute(dockerPath) || !/^sha256:[a-f0-9]{64}$/.test(image) ||
      !/^(?:unix:\/\/\/[^?\x00]+|npipe:\/\/\/\/\.\/pipe\/[\w.-]+)$/.test(endpoint)) {
    throw new Error("Expected an absolute Docker CLI path, local image ID and local Docker endpoint.");
  }
  const runner = readFileSync(new URL("./docker-runner.js", import.meta.url), "utf8");
  const options = {
    windowsHide: true, cwd: tmpdir(),
    env: { SystemRoot: process.env.SystemRoot, DOCKER_CONFIG: join(tmpdir(), "arcbase-" + randomUUID()) },
  };
  const host = ["--host", endpoint];

  async function control(args: string[], signal?: AbortSignal, timeout = 10000) {
    const { stdout } = await docker(dockerPath, [...host, ...args], {
      ...options, timeout, killSignal: "SIGKILL", maxBuffer: 1024 * 1024, ...(signal && { signal }),
    });
    return stdout.trim();
  }

  async function recoverContainerId(name: string) {
    for (const backoff of [0, 100, 300, 900]) {
      if (backoff) await delay(backoff);
      const found = await control([
        "container", "ls", "--all", "--no-trunc", "--filter", "name=^/" + name + "$", "--format", "{{.ID}}",
      ]);
      if (/^[a-f0-9]{64}$/.test(found)) return found;
      if (found) break;
    }
    throw new ToolRequestError("SANDBOX_CLEANUP_FAILED");
  }

  async function stopped(id: string) {
    const state = JSON.parse(await control(["container", "inspect", "--format", "{{json .State}}", id]));
    return state.Running === false && (state.Status === "exited" || state.Status === "created");
  }

  async function terminate(
    id: string,
    graceMs: number,
    report: (progress: SandboxProgress) => void,
  ): Promise<NonNullable<SandboxProgress["termination"]>> {
    if (await stopped(id).catch(() => false)) return "already-stopped";
    report({ state: "terminating" });
    const signalled = await control(["kill", "--signal=SIGTERM", id]).then(() => true, () => false);
    if (signalled) {
      const deadline = performance.now() + graceMs;
      await control(["wait", id], undefined, graceMs).catch(() => undefined);
      if (await stopped(id).catch(() => false)) return "graceful";
      const remaining = deadline - performance.now();
      if (remaining > 0) {
        await delay(remaining);
        if (await stopped(id).catch(() => false)) return "graceful";
      }
    } else if (await stopped(id).catch(() => false)) {
      return "already-stopped";
    }
    report({ state: "forcing" });
    const killed = await control(["kill", "--signal=SIGKILL", id]).then(() => true, () => false);
    if (!await stopped(id)) throw new ToolRequestError("SANDBOX_CLEANUP_FAILED");
    return killed ? "forced" : "already-stopped";
  }

  const backend: CommandSandbox = {
    awaitCleanup: true,
    supports,
    async execute(request, signal, report) {
      if (!supports(request)) throw new ToolRequestError("SANDBOX_UNAVAILABLE");
      if (!report || !claimProcessSlot(report)) {
        return trackProcess(backend, request, signal, progress => backend.execute(request, signal, progress));
      }
      signal.throwIfAborted();
      const timeout = AbortSignal.timeout(request.commandTimeoutMs);
      const stop = AbortSignal.any([signal, timeout]);
      const name = "arcbase-" + randomUUID();
      const args = ["--input-type=module", "-e", runner, "--", request.snapshot.digest,
        request.executable, ...request.args];
      let id: string | undefined;
      let creationPending = true;
      let mayBeRunning = false;
      report({ state: "creating", containerName: name });
      try {
        const created = await control([
          "create", "--name", name, "--pull=never", "--interactive", "--init", "--network=none",
          "--read-only", "--user", user, "--cap-drop=ALL", "--security-opt=no-new-privileges=true",
          "--pids-limit=128", "--memory=1g", "--memory-swap=1g", "--cpus=2",
          "--tmpfs", "/workspace:" + workspace, "--tmpfs", "/tmp:" + temporary,
          "--workdir=/", "--no-healthcheck", "--log-driver=none", "--env=NODE_OPTIONS=",
          "--env=NODE_PATH=", "--entrypoint", node, image, ...args,
        ]);
        if (!/^[a-f0-9]{64}$/.test(created)) throw new ToolRequestError("SANDBOX_UNAVAILABLE");
        id = created;
        creationPending = false;
        stop.throwIfAborted();
        report({ state: "verifying", containerId: id });
        const inspect = ["container", "inspect", "--format", "{{json .}}", id];
        verifyContainer(await control(inspect, stop), image, args);
        report({ state: "starting", containerId: id });
        mayBeRunning = true;
        const child = spawn(dockerPath, [...host, "start", "--attach", "--interactive", id], {
          ...options, signal: stop, killSignal: "SIGKILL", stdio: "pipe",
        });
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        let truncated = false;
        function collect(chunks: Buffer[]) {
          let available = request.maxOutputBytes;
          return (chunk: Buffer) => {
            const size = Math.min(available, chunk.length);
            if (size) chunks.push(chunk.subarray(0, size));
            if (size < chunk.length) truncated = true;
            available -= size;
          };
        }
        const collectOutput = collect(stdout);
        let headerBytes = 0;
        child.stdout.on("data", (chunk: Buffer) => {
          if (headerBytes < 0) return;
          if (headerBytes < startedHeader.length) {
            const size = Math.min(chunk.length, startedHeader.length - headerBytes);
            if (!chunk.subarray(0, size).equals(startedHeader.subarray(headerBytes, headerBytes + size))) {
              headerBytes = -1;
              return;
            }
            headerBytes += size;
            if (headerBytes < startedHeader.length) return;
            report({ state: "running" });
            chunk = chunk.subarray(size);
          }
          collectOutput(chunk);
        });
        child.stderr.on("data", collect(stderr));
        const finished = new Promise<number | null>((resolve, reject) => {
          child.once("error", reject);
          child.once("close", resolve);
        });
        const [code] = await Promise.all([finished, pipeline(snapshotLines(request.snapshot, stop), child.stdin, { signal: stop })]);
        const { State } = JSON.parse(await control(inspect, stop));
        mayBeRunning = State.Status !== "exited" || State.Running !== false;
        if (headerBytes !== startedHeader.length || mayBeRunning ||
            State.OOMKilled || State.Error || State.ExitCode !== code || code === 125) {
          throw new ToolRequestError("SANDBOX_UNAVAILABLE");
        }
        return { exitCode: State.ExitCode, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString(), truncated };
      } catch (error) {
        if (creationPending && error instanceof Error && "syscall" in error &&
            typeof error.syscall === "string" && error.syscall.startsWith("spawn ")) {
          creationPending = false;
        }
        if (timeout.aborted && stop.reason === timeout.reason) throw new ToolRequestError("COMMAND_TIMEOUT");
        stop.throwIfAborted();
        if (error instanceof ToolRequestError) throw error;
        throw new ToolRequestError("SANDBOX_UNAVAILABLE");
      } finally {
        try {
          if (creationPending) id = await recoverContainerId(name);
          if (id) {
            const termination = mayBeRunning ? await terminate(id, request.terminationGraceMs ?? 5000, report) : undefined;
            report({ state: "cleaning", containerId: id, ...(termination && { termination }) });
            await control(["rm", "--volumes", id]);
          }
        } catch {
          throw new ToolRequestError("SANDBOX_CLEANUP_FAILED");
        }
      }
    },
  };
  return backend;
}
