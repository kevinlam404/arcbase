import { opendir } from "node:fs/promises";
import { join } from "node:path";
import { PACKAGE_TYPES, type HarnessManifest, type PackageManifest } from "@arcbase/core";
import type { RegistryResult } from "./errors.js";
import { loadHarnessManifest, loadManifest } from "./loader.js";

const MAX_DISCOVERY_ENTRIES = 1024;

export function discoverPackages(root: string): Promise<RegistryResult<readonly PackageManifest[]>> {
  return discover(root, PACKAGE_TYPES, loadManifest);
}

export function discoverHarnesses(root: string): Promise<RegistryResult<readonly HarnessManifest[]>> {
  return discover(root, ["harness"], loadHarnessManifest);
}

async function discover<T>(
  root: string,
  types: readonly string[],
  load: (root: string, id: string) => Promise<RegistryResult<T>>,
): Promise<RegistryResult<readonly T[]>> {
  const ids: string[] = [];
  const directories = ["."];
  let entriesRead = 0;

  for (const directory of directories) {
    const atRoot = directory === ".";
    try {
      const entries = await opendir(join(root, directory));
      for await (const entry of entries) {
        if (++entriesRead > MAX_DISCOVERY_ENTRIES) {
          return {
            success: false,
            error: {
              code: "REGISTRY_LIMIT_EXCEEDED",
              message: `Discovery exceeded ${MAX_DISCOVERY_ENTRIES} directory entries.`,
              path: directory,
            },
          };
        }

        if (atRoot && !types.includes(entry.name)) continue;
        if (entry.name.startsWith(".")) continue;

        const path = atRoot ? entry.name : `${directory}/${entry.name}`;
        if (entry.isSymbolicLink()) {
          return {
            success: false,
            error: { code: "UNSAFE_PATH", message: "Symbolic links are not allowed.", path },
          };
        }

        if (!entry.isDirectory()) continue;
        if (atRoot) directories.push(entry.name);
        else ids.push(path);
      }
    } catch {
      return {
        success: false,
        error: {
          code: "FILE_READ_ERROR",
          message: "Unable to list registry directory.",
          path: directory,
        },
      };
    }
  }

  const manifests: T[] = [];
  for (const id of ids.sort()) {
    const manifest = await load(root, id);
    if (!manifest.success) return manifest;
    manifests.push(manifest.data);
  }

  return { success: true, data: manifests };
}
