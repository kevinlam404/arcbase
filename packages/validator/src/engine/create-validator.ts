import { createRequire } from "node:module";
import { Ajv2020 } from "ajv/dist/2020.js";

import { registerSchemas } from "./register-schemas.js";

const require = createRequire(import.meta.url);

const addFormats = require("ajv-formats") as
  typeof import("ajv-formats").default;

export function createValidator(): Ajv2020 {
  const validator = new Ajv2020({
    strict: true,
    allErrors: true,
    validateSchema: true,
    coerceTypes: false,
    removeAdditional: false,
    useDefaults: false,
  });

  addFormats(validator);

  registerSchemas(validator);

  return validator;
}