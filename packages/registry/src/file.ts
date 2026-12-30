import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { registryFailure, type RegistryResult } from "./errors.js";

const MAX_FILE_SIZE = 1024 * 1024;

export async function readRegistryFile(
  root: string,
  segments: readonly string[],
  missingCode: "PACKAGE_NOT_FOUND" | "RULE_NOT_FOUND" | "HARNESS_NOT_FOUND" | "COMPONENT_NOT_FOUND",
): Promise<RegistryResult<string>> {
  const parts = [...segments];
  const path = parts.join("/");

  if (
    !parts.length ||
    parts.some(part => !part || part === "." || part === ".." || /[\\/:\0]/.test(part))
  ) {
    return registryFailure("UNSAFE_PATH", path, "Invalid registry path segment.");
  }

  try {
    const base = await realpath(root);
    let current = base;

    for (const segment of parts) {
      current = join(current, segment);

      const stats = await lstat(current);

      if (stats.isSymbolicLink()) {
        return registryFailure("UNSAFE_PATH", path, "Symbolic links are not allowed.");
      }
    }

    const resolved = await realpath(current);
    const destination = relative(base, resolved);

    if (
      destination === ".." ||
      destination.startsWith(`..${sep}`) ||
      isAbsolute(destination)
    ) {
      return registryFailure("UNSAFE_PATH", path, "Path escapes the registry directory.");
    }

    const stats = await lstat(resolved);

    if (!stats.isFile()) {
      return registryFailure("FILE_READ_ERROR", path, "Expected a regular file.");
    }

    const file = await open(resolved, "r");

    try {
      const { size } = await file.stat();
      const buffer = Buffer.alloc(Math.min(size, MAX_FILE_SIZE) + 1);
      let offset = 0;

      while (offset < buffer.length) {
        const { bytesRead } = await file.read(
          buffer,
          offset,
          buffer.length - offset,
          offset,
        );

        if (bytesRead === 0) break;

        offset += bytesRead;
      }

      if (offset > MAX_FILE_SIZE) {
        return registryFailure("FILE_TOO_LARGE", path, "Registry file exceeds the 1 MiB limit.");
      }

      if (offset !== size) {
        return registryFailure("FILE_READ_ERROR", path, "File size changed while reading. Retry the operation.");
      }

      return {
        success: true,
        data: buffer.toString("utf8", 0, offset),
      };
    } finally {
      await file.close();
    }
  } catch (error) {
    const missing =
      error instanceof Error &&
      "code" in error &&
      error.code === "ENOENT";

    return registryFailure(
      missing ? missingCode : "FILE_READ_ERROR",
      path,
      missing ? "Registry file not found." : "Unable to read registry file.",
    );
  }
}
