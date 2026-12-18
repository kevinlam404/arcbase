import type { ValidationError } from "../errors/validation-error.js";

export type ValidationResult<T> =
  | {
      readonly success: true;
      readonly data: T;
    }
  | {
      readonly success: false;
      readonly errors: readonly ValidationError[];
    };