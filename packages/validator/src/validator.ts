import type { EngineeringRule, HarnessComponents, HarnessManifest, PackageManifest } from "@arcbase/core";
import { Ajv2020 } from "ajv/dist/2020.js";
import formats from "ajv-formats";

import {
  schemaError,
  type ValidationError,
  type ValidationResult,
} from "./errors.js";

import {
  type HarnessDocuments,
  validateHarnessReferences,
  validateHarnessManifestSemantics,
} from "./harness.js";

import {
  harnessManifestId,
  harnessComponentsId,
  manifestId,
  registerSchemas,
  ruleId,
} from "./schemas.js";

import {
  validateManifestSemantics,
  validateRuleSemantics,
} from "./semantics.js";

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

  function validate<T>(
    id: string,
    data: unknown,
    validateSemantics: (data: T) => ValidationError[],
  ): ValidationResult<T> {
    engine ??= createValidator();

    const check = engine.getSchema<T>(id);

    if (!check) {
      throw new Error(`Schema not registered: ${id}`);
    }

    if ("$async" in check) {
      throw new Error(`Expected synchronous schema: ${id}`);
    }

    if (!check(data)) {
      if (!check.errors?.length) {
        throw new Error(`No validation details for ${id}`);
      }

      return {
        success: false,
        errors: check.errors.map(schemaError),
      };
    }

    const errors = validateSemantics(data);

    if (errors.length > 0) {
      return {
        success: false,
        errors,
      };
    }

    return {
      success: true,
      data,
    };
  }

  return {
    validateHarnessManifest: (data: unknown) =>
      validate<HarnessManifest>(harnessManifestId, data, validateHarnessManifestSemantics),

    validateHarnessComponents(data: unknown, harnessId?: string): ValidationResult<HarnessComponents> {
      const result = validate<HarnessDocuments>(
        harnessComponentsId,
        data,
        documents => validateHarnessReferences(documents, harnessId),
      );
      if (!result.success) return result;

      const { tools, ...components } = result.data;
      return { success: true, data: { ...components, tools: tools.tools } };
    },

    validateManifest: (data: unknown) =>
      validate<PackageManifest>(
        manifestId,
        data,
        validateManifestSemantics,
      ),

    validateRule: (data: unknown) =>
      validate<EngineeringRule>(
        ruleId,
        data,
        validateRuleSemantics,
      ),
  };
}

export const {
  validateManifest,
  validateRule,
  validateHarnessManifest,
  validateHarnessComponents,
} = validationFunctions();
