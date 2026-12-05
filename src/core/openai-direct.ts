// OpenAI models (ids starting "openai/") are called on OpenAI's own API, not through OpenRouter.
// Every other model keeps going through OpenRouter.

const OPENAI_PREFIX = "openai/";

/** True when the model id belongs to OpenAI and so is called on OpenAI's API directly. */
export function isOpenAIModel(modelId: string): boolean {
  return modelId.startsWith(OPENAI_PREFIX);
}

/** The id OpenAI's API knows the model by: "openai/gpt-6.2-sol" → "gpt-6.2-sol". */
export function openAINativeId(modelId: string): string {
  return isOpenAIModel(modelId) ? modelId.slice(OPENAI_PREFIX.length) : modelId;
}

/** Base URL of OpenAI's API. OPENAI_BASE_URL overrides it (a proxy, or a stand-in server for tests). */
export function openAIBaseUrl(): string {
  return (process.env.OPENAI_BASE_URL?.trim() || "https://api.openai.com/v1").replace(/\/+$/, "");
}

/** The OpenAI API key, or throws when an OpenAI model is used without one. */
export function openAIKey(): string {
  const key = process.env.OPENAI_API_KEY?.trim() ?? "";
  if (!key) throw new Error("OPENAI_API_KEY is required to run OpenAI models (openai/*)");
  return key;
}

/** The model ids this OpenAI key can use. Also proves the key works. */
export async function listOpenAIModelIds(apiKey: string): Promise<string[]> {
  const res = await fetch(`${openAIBaseUrl()}/models`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`OpenAI /models ${res.status}: ${body.slice(0, 200)}`);
  }
  const data = await res.json() as { data?: Array<{ id: string }> };
  return (data.data ?? []).map((m) => m.id);
}
