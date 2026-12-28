import { createResponsesProvider, type ResponsesProviderOptions } from "./responses.js";

export type OpenAIProviderOptions = ResponsesProviderOptions;

export function createOpenAIProvider(options: OpenAIProviderOptions) {
  return createResponsesProvider("openai", options);
}
