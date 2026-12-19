import type { Result } from "@arcbase/core";
import type { ValidationError } from "@arcbase/validator";

export type RegistryErrorCode =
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
