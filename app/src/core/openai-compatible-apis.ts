/**
 * ADR-411: well-known APIs that speak OpenAI chat completions with a bearer key, offered in Add provider account with
 * their documented base URL filled in. The human can edit the URL, and Other takes any base URL; the service decides
 * nothing from this list.
 */
export interface OpenAiCompatibleApi {
  readonly id: string;
  readonly name: string;
  readonly baseUrl: string;
}

export const OPENAI_COMPATIBLE_APIS: readonly OpenAiCompatibleApi[] = [
  { id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1" },
  { id: "gemini", name: "Google Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" },
  { id: "groq", name: "Groq", baseUrl: "https://api.groq.com/openai/v1" },
  { id: "mistral", name: "Mistral", baseUrl: "https://api.mistral.ai/v1" },
  { id: "xai", name: "xAI", baseUrl: "https://api.x.ai/v1" },
  { id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com/v1" },
  { id: "together", name: "Together AI", baseUrl: "https://api.together.xyz/v1" },
  { id: "fireworks", name: "Fireworks AI", baseUrl: "https://api.fireworks.ai/inference/v1" },
  { id: "cerebras", name: "Cerebras", baseUrl: "https://api.cerebras.ai/v1" },
  { id: "deepinfra", name: "DeepInfra", baseUrl: "https://api.deepinfra.com/v1/openai" },
  { id: "moonshot", name: "Moonshot AI", baseUrl: "https://api.moonshot.ai/v1" },
  { id: "zai", name: "Z.ai", baseUrl: "https://api.z.ai/api/paas/v4" },
  { id: "alibaba", name: "Alibaba Cloud Model Studio", baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1" },
  { id: "nvidia", name: "NVIDIA", baseUrl: "https://integrate.api.nvidia.com/v1" },
  { id: "huggingface", name: "Hugging Face", baseUrl: "https://router.huggingface.co/v1" },
];

/** The select value for an API preset, or for Other (`api:other`), kept apart from provider driver IDs. */
export const OTHER_OPENAI_COMPATIBLE_API = "api:other";
export function openAiCompatibleApiChoice(id: string): string { return `api:${id}`; }

/** The preset a select value names, `other` for Other, or undefined for a provider driver. */
export function selectedOpenAiCompatibleApi(choice: string): OpenAiCompatibleApi | "other" | undefined {
  if (choice === OTHER_OPENAI_COMPATIBLE_API) return "other";
  return choice.startsWith("api:") ? OPENAI_COMPATIBLE_APIS.find(({ id }) => `api:${id}` === choice) : undefined;
}
