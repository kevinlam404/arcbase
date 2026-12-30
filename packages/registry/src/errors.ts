import type { Result } from "@arcbase/core";
import type { ValidationError } from "@arcbase/validator";

export type RegistryErrorCode =
  | "INVALID_HARNESS_ID"
  | "HARNESS_NOT_FOUND"
  | "COMPONENT_NOT_FOUND"
  | "INVALID_COMPONENT"
  | "PACKAGE_NOT_FOUND"
  | "RULE_NOT_FOUND"
  | "INVALID_PACKAGE_ID"
  | "INVALID_RULE_ID"
  | "INVALID_MANIFEST"
  | "INVALID_RULE"
  | "FILE_READ_ERROR"
  | "UNSAFE_PATH"
  | "REGISTRY_LIMIT_EXCEEDED"
  | "FILE_TOO_LARGE";

export interface RegistryError {
  readonly code: RegistryErrorCode;
  readonly message: string;
  readonly path: string;
  readonly details?: readonly ValidationError[];
}

export type RegistryResult<T> = Result<T, { error: RegistryError }>;

export function registryFailure(
  code: RegistryErrorCode,
  path: string,
  message: string,
  details?: readonly ValidationError[],
): RegistryResult<never> {
  return { success: false, error: { code, message, path, ...(details && { details }) } };
}
