import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { aborted, isDeepStrictEqual, promisify } from "node:util";
import {
  claimProcessSlot, restrictedPathMatcher, ToolRequestError, trackProcess,
  type CommandSandbox, type SandboxProgress, type SandboxRequest, type SandboxSnapshot,
} from "@arcbase/runtime/sandbox";
import {
  acknowledgeCleanup, ownershipDirectory, ownershipRecords, reclaimContainer, reserveContainer, type ContainerLease,
} from "./ownership.js";

const docker = promisify(execFile);
const workspace = "rw,exec,nosuid,nodev,size=256m,uid=1000,gid=1000,mode=0700";
const temporary = "rw,noexec,nosuid,nodev,size=128m,mode=1777";
const user = "1000:1000";
const node = "/usr/local/bin/node";
const startedHeader = Buffer.from("arcbase:started\n");

function checkedSnapshot(snapshot: SandboxSnapshot, deniedPaths: readonly string[]): SandboxSnapshot {
  const denied = restrictedPathMatcher(deniedPaths);
  const entries = snapshot.entries.map(({ path, executable, content }) => {
    if (denied(path)) throw new ToolRequestError("POLICY_DENIED");
    return { path, executable, content };
  });
  return { digest: snapshot.digest, entries };
}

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

export interface ContainerRecovery {
  removed: string[];
  missing: string[];
  active: string[];
  unresolved: string[];
}

export interface DockerSandbox extends CommandSandbox {
  checkAvailable(signal?: AbortSignal): Promise<void>;
  recover(): Promise<ContainerRecovery>;
}

export function createDockerSandbox({
  dockerPath, image, stateDirectory = join(homedir(), ".arcbase", "containers"),
  endpoint = process.platform === "win32" ? "npipe:////./pipe/dockerDesktopLinuxEngine" : "unix:///var/run/docker.sock",
}: { dockerPath: string; image: string; endpoint?: string; stateDirectory?: string }): DockerSandbox {
  if (!isAbsolute(stateDirectory) || !isAbsolute(dockerPath) || !/^sha256:[a-f0-9]{64}$/.test(image) ||
      !/^(?:unix:\/\/\/[^?\x00]+|npipe:\/\/\/\/\.\/pipe\/[\w.-]+)$/.test(endpoint)) {
    throw new Error("Expected an absolute Docker CLI path, local image ID and local Docker endpoint.");
  }
  const runner = readFileSync(new URL("./docker-runner.js", import.meta.url), "utf8");
  const options = {
    windowsHide: true, cwd: tmpdir(),
    env: { SystemRoot: process.env.SystemRoot, DOCKER_CONFIG: join(tmpdir(), "arcbase-" + randomUUID()) },
  };
  const host = ["--host", endpoint];
  const directory = ownershipDirectory(stateDirectory, endpoint);

  async function control(args: string[], signal?: AbortSignal, timeout = 10000) {
    const { stdout } = await docker(dockerPath, [...host, ...args], {
      ...options, timeout, killSignal: "SIGKILL", maxBuffer: 1024 * 1024, ...(signal && { signal }),
    });
    return stdout.trim();
  }

  async function findContainerByName(name: string) {
    for (const backoff of [0, 100, 300, 900]) {
      if (backoff) await delay(backoff);
      const found = await control([
        "container", "ls", "--all", "--no-trunc", "--filter", "name=^/" + name + "$", "--format", "{{.ID}}",
      ]);
      if (/^[a-f0-9]{64}$/.test(found)) return found;
      if (found) throw new ToolRequestError("SANDBOX_CLEANUP_FAILED");
    }
    return undefined;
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

  async function inspectOwned(lease: ContainerLease, id: string, signal?: AbortSignal) {
    const json = await control(["container", "inspect", "--format", "{{json .}}", id], signal);
    const container = JSON.parse(json);
    if (container.Id !== id || container.Name !== "/" + lease.name || container.Image !== lease.image ||
        Object.entries(lease.labels).some(([key, value]) => container.Config?.Labels?.[key] !== value)) {
      throw new ToolRequestError("SANDBOX_CLEANUP_FAILED");
    }
    return json;
  }

  async function recoverOne(lease: NonNullable<ReturnType<typeof reclaimContainer>>) {
    if (!("containerId" in lease)) {
      if (await findContainerByName(lease.name)) throw new ToolRequestError("RECOVERY_REQUIRED");
      return "missing";
    }
    const id = lease.containerId ?? await findContainerByName(lease.name);
    if (!id) return "missing";
    if (lease.containerId) {
      const found = await control([
        "container", "ls", "--all", "--no-trunc", "--filter", "id=" + id, "--format", "{{.ID}}",
      ]);
      if (!found) return "missing";
      if (found !== id) throw new ToolRequestError("SANDBOX_CLEANUP_FAILED");
    }
    await inspectOwned(lease, id);
    if (!lease.containerId) lease.bind(id);
    await terminate(id, lease.graceMs, () => {});
    await control(["rm", "--volumes", id]);
    return "removed";
  }

  async function recoverAbandoned() {
    const result: ContainerRecovery = { removed: [], missing: [], active: [], unresolved: [] };
    for (const processId of ownershipRecords(directory)) {
      try {
        const lease = reclaimContainer(directory, processId);
        if (!lease) {
          if (lease === undefined) result.active.push(processId);
          continue;
        }
        let outcome: "removed" | "missing" | undefined;
        try {
          outcome = await recoverOne(lease);
        } finally {
          lease.close(outcome !== undefined);
        }
        result[outcome].push(processId);
      } catch {
        result.unresolved.push(processId);
      }
    }
    return result;
  }

  let recovery: Promise<ContainerRecovery> | undefined;
  let initialized = false;

  const backend: DockerSandbox = {
    awaitCleanup: true,
    supports,
    async checkAvailable(signal) {
      const found = await control(["image", "inspect", "--format", "{{.Id}} {{.Os}}", image], signal);
      if (found !== image + " linux") throw new ToolRequestError("SANDBOX_UNAVAILABLE");
    },
    recover() {
      recovery ??= recoverAbandoned().then(result => {
        initialized = result.unresolved.length === 0;
        return result;
      }).catch(error => {
        initialized = false;
        throw error;
      }).finally(() => { recovery = undefined; });
      return recovery;
    },
    async execute(request, signal, report) {
      if (!supports(request)) throw new ToolRequestError("SANDBOX_UNAVAILABLE");
      const slot = report && claimProcessSlot(report, (id, session) => acknowledgeCleanup(directory, id, session));
      if (!report || !slot) {
        return trackProcess(backend, request, signal, progress => backend.execute(request, signal, progress));
      }
      signal.throwIfAborted();
      const snapshot = checkedSnapshot(request.snapshot, request.deniedReadPaths);
      const timeout = AbortSignal.timeout(request.commandTimeoutMs);
      const stop = AbortSignal.any([signal, timeout]);
      let lease: ContainerLease;
      try {
        if (!initialized || recovery) await Promise.race([backend.recover(), aborted(stop, slot)]);
        stop.throwIfAborted();
        if (!initialized) throw new ToolRequestError("RECOVERY_REQUIRED");
        lease = reserveContainer(directory, { ...slot, image, graceMs: request.terminationGraceMs ?? 5000 });
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof ToolRequestError) throw error;
        throw new ToolRequestError(timeout.aborted ? "COMMAND_TIMEOUT" : "SANDBOX_UNAVAILABLE");
      }
      const { name } = lease;
      const args = ["--input-type=module", "-e", runner, "--", snapshot.digest,
        request.executable, ...request.args];
      let id: string | undefined;
      let creationPending = true;
      let verifiedOwner = false;
      let mayBeRunning = false;
      report({ state: "creating", resourceName: name });
      try {
        const created = await control([
          "create", "--name", name, "--pull=never", "--interactive", "--init", "--network=none",
          ...Object.entries(lease.labels).flatMap(([key, value]) => ["--label", key + "=" + value]),
          "--read-only", "--user", user, "--cap-drop=ALL", "--security-opt=no-new-privileges=true",
          "--pids-limit=128", "--memory=1g", "--memory-swap=1g", "--cpus=2",
          "--tmpfs", "/workspace:" + workspace, "--tmpfs", "/tmp:" + temporary,
          "--workdir=/", "--no-healthcheck", "--log-driver=none", "--env=NODE_OPTIONS=",
          "--env=NODE_PATH=", "--entrypoint", node, image, ...args,
        ]);
        if (!/^[a-f0-9]{64}$/.test(created)) throw new ToolRequestError("SANDBOX_UNAVAILABLE");
        id = created;
        creationPending = false;
        lease.bind(id);
        stop.throwIfAborted();
        report({ state: "verifying", resourceId: id });
        const inspected = await inspectOwned(lease, id, stop);
        verifiedOwner = true;
        verifyContainer(inspected, image, args);
        report({ state: "starting", resourceId: id });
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
        const input = snapshotLines(snapshot, stop);
        const [code] = await Promise.all([finished, pipeline(input, child.stdin, { signal: stop })]);
        verifiedOwner = false;
        const { State } = JSON.parse(await inspectOwned(lease, id, stop));
        verifiedOwner = true;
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
        let resolved = false;
        try {
          if (creationPending) id = await findContainerByName(name);
          if (id) {
            if (!verifiedOwner) await inspectOwned(lease, id);
            if (!lease.containerId) lease.bind(id);
            const termination = mayBeRunning ? await terminate(id, lease.graceMs, report) : undefined;
            report({ state: "cleaning", resourceId: id, ...(termination && { termination }) });
            await control(["rm", "--volumes", id]);
          }
          resolved = true;
        } catch {
          initialized = false;
          throw new ToolRequestError("SANDBOX_CLEANUP_FAILED");
        } finally {
          try {
            lease.close(resolved || "await-recovery");
          } catch {
            initialized = false;
            throw new ToolRequestError(resolved ? "RECOVERY_REQUIRED" : "SANDBOX_CLEANUP_FAILED");
          }
        }
      }
    },
  };
  return backend;
}
