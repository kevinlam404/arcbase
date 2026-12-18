import { parseDocument } from "yaml";

import type { ValidationResult } from "../types/validation-result.js";

export function parseYaml(content: string): ValidationResult<unknown> {
  const document = parseDocument(content, {
    strict: true,
    uniqueKeys: true,
  });

  if (document.errors.length > 0) {
    return {
      success: false,
      errors: document.errors.map((error) => ({
        path: "",
        message: error.message,
        keyword: "yaml",
      })),
    };
  }

  try {
    return {
      success: true,
      data: document.toJS({
        maxAliasCount: 100,
      }),
    };
  } catch (error) {
    return {
      success: false,
      errors: [
        {
          path: "",
          message:
            error instanceof Error
              ? error.message
              : "Failed to convert YAML document.",
          keyword: "yaml",
        },
      ],
    };
  }
}