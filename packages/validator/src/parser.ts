import { parseDocument } from "yaml";
import { yamlError, type ValidationResult } from "./errors.js";

export function parseYaml(content: string): ValidationResult<unknown> {
  try {
    const document = parseDocument(content, { strict: true, uniqueKeys: true });
    if (document.errors.length) {
      return { success: false, errors: document.errors.map(yamlError) };
    }
    return { success: true, data: document.toJS({ maxAliasCount: 100 }) };
  } catch (error) {
    return { success: false, errors: [yamlError(error)] };
  }
}
