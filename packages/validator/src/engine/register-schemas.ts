import { readFileSync } from "node:fs";
import type { Ajv2020 } from "ajv/dist/2020.js";
import type { SchemaObject } from "ajv";

import { SCHEMA_PATHS } from "./schema-paths.js";

const schemaDirectory = new URL(
  "../../../../schemas/",
  import.meta.url,
);

export function registerSchemas(validator: Ajv2020): void {
  for (const path of SCHEMA_PATHS) {
    const fileUrl = new URL(path, schemaDirectory);

    const content = readFileSync(fileUrl, "utf8");

    const schema: unknown = JSON.parse(content);

    if (
      typeof schema !== "object" ||
      schema === null ||
      Array.isArray(schema) ||
      !("$id" in schema) ||
      typeof schema.$id !== "string"
    ) {
      throw new Error(`Invalid schema definition: ${path}`);
    }

    validator.addSchema(schema as SchemaObject);
  }
}