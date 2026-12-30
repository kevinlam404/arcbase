import {
  createAnthropicProvider, createDeepSeekProvider, createGeminiProvider, createGrokProvider,
  createKimiProvider, createMuseProvider, createOpenAIProvider,
} from "@arcbase/runtime";

export const defaultProvider = "openai";
export const providers = new Map([
  [defaultProvider, { create: createOpenAIProvider, key: "OPENAI_API_KEY" }],
  ["gemini", { create: createGeminiProvider, key: "GEMINI_API_KEY" }],
  ["anthropic", { create: createAnthropicProvider, key: "ANTHROPIC_API_KEY" }],
  ["grok", { create: createGrokProvider, key: "XAI_API_KEY" }],
  ["kimi", { create: createKimiProvider, key: "MOONSHOT_API_KEY" }],
  ["muse", { create: createMuseProvider, key: "META_API_KEY" }],
  ["deepseek", { create: createDeepSeekProvider, key: "DEEPSEEK_API_KEY" }],
]);
