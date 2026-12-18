import type { EngineeringRule, PackageManifest } from "@arcbase/core";
import { Ajv2020 } from "ajv/dist/2020.js";
import formats from "ajv-formats";
import { schemaError, type ValidationResult } from "./errors.js";
import { manifestId, registerSchemas, ruleId } from "./schemas.js";

export function createValidator(): Ajv2020 {
  const validator = new Ajv2020({
    strict: true,
    allErrors: true,
    ownProperties: true,
    coerceTypes: false,
    removeAdditional: false,
    useDefaults: false,
  });
  formats.default(validator);
  registerSchemas(validator);
  return validator;
}

function validationFunctions() {
  let engine: Ajv2020 | undefined;

  function validate<T>(id: string, data: unknown): ValidationResult<T> {
    engine ??= createValidator();
    const check = engine.getSchema<T>(id);
    if (!check) throw new Error(`Schema not registered: ${id}`);
    if ("$async" in check) throw new Error(`Expected synchronous schema: ${id}`);
    if (check(data)) return { success: true, data };
    if (!check.errors?.length) throw new Error(`No validation details for ${id}`);
    return { success: false, errors: check.errors.map(schemaError) };
  }

  return {
    validateManifest: (data: unknown) => validate<PackageManifest>(manifestId, data),
    validateRule: (data: unknown) => validate<EngineeringRule>(ruleId, data),
  };
}

export const { validateManifest, validateRule } = validationFunctions();
