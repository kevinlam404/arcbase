export interface ValidationError {
  readonly path: string;
  readonly message: string;
  readonly keyword: string;
}