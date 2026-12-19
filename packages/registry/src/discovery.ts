import { opendir } from "node:fs/promises";
import { join } from "node:path";
import { PACKAGE_TYPES, type PackageManifest } from "@arcbase/core";
import type { RegistryResult } from "./errors.js";
import { loadManifest } from "./loader.js";

const MAX_DISCOVERY_ENTRIES = 1024;

export async function discoverPackages(
  root: string,
): Promise<RegistryResult<readonly PackageManifest[]>> {
  const packageIds: string[] = [];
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

        if (atRoot && !PACKAGE_TYPES.some(type => type === entry.name)) continue;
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
        else packageIds.push(path);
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

  const manifests: PackageManifest[] = [];
  for (const packageId of packageIds.sort()) {
    const manifest = await loadManifest(root, packageId);
    if (!manifest.success) return manifest;
    manifests.push(manifest.data);
  }

  return { success: true, data: manifests };
}
