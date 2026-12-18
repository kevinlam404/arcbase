export type Result<T, Failure extends object> =
  | { readonly success: true; readonly data: T }
  | ({ readonly success: false } & Readonly<Failure>);
