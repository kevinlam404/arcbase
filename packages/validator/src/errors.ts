import type { ErrorObject } from "ajv";

export interface ValidationError {
  readonly path: string;
  readonly message: string;
  readonly keyword: string;
}

export type ValidationResult<T> =
  | { readonly success: true; readonly data: T }
  | { readonly success: false; readonly errors: readonly ValidationError[] };

export function schemaError(error: ErrorObject): ValidationError {
  const { keyword, params, instancePath } = error;
  let path = instancePath;
  if (keyword === "required" || keyword === "additionalProperties") {
    const field: unknown = keyword === "required"
      ? params.missingProperty
      : params.additionalProperty;
    if (typeof field === "string") {
      path += "/" + field.replaceAll("~", "~0").replaceAll("/", "~1");
    }
  }

  let message = error.message ?? "Validation failed.";
  if (keyword === "enum" && Array.isArray(params.allowedValues)) {
    message = `Expected one of: ${params.allowedValues.join(", ")}.`;
  }
  return { path, message, keyword };
}

export function yamlError(error: unknown): ValidationError {
  return {
    path: "",
    message: error instanceof Error ? error.message : "Failed to parse YAML.",
    keyword: "yaml",
  };
}
