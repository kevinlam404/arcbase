import { hasSensitiveModelInput, SensitiveModelInputError, type ModelRequest } from "./provider.js";

export function createModelTransport(
  transport: typeof globalThis.fetch,
  apiKey: string,
  headers: Readonly<Record<string, string>>,
) {
  const encodedKey = JSON.stringify(apiKey).slice(1, -1);

  function serialize(request: ModelRequest, body: object) {
    const payload = JSON.stringify(body);
    if (hasSensitiveModelInput(request) || payload.includes(encodedKey)) throw new SensitiveModelInputError();
    return payload;
  }

  async function post(url: string, body: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const response = await transport(url, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body,
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { status: response.status, ok: false } as const;
    }
    const payload: unknown = await response.json().catch(() => undefined);
    signal.throwIfAborted();
    return { ok: true, payload } as const;
  }

  return { serialize, post };
}
