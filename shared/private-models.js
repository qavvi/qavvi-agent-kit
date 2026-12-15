// Fixed choices. Never accept arbitrary model names, prices, or fallbacks from
// the client. Prices in USD per million text tokens, validated before dispatch.
export const privateModels = Object.freeze(
  [
    {
      id: "anthropic/claude-sonnet-4.6",
      name: "Claude Sonnet 4.6",
      provider: "anthropic",
      host: "Anthropic",
      input: 3,
      output: 15,
    },
    {
      id: "openai/gpt-5.4-mini",
      name: "GPT-5.4 mini",
      provider: "openai",
      host: "OpenAI",
      input: 0.75,
      output: 4.5,
    },
    {
      id: "google/gemini-3.5-flash",
      name: "Gemini 3.5 Flash",
      provider: "vertex",
      host: "Google Vertex AI",
      input: 1.5,
      output: 9,
    },
  ].map((m) =>
    Object.freeze({
      ...m,
      pricing: "$" + m.input + " in · $" + m.output + " out per 1M tokens",
    }),
  ),
);

export const privateModel = (id) => privateModels.find((m) => m.id === id);
export const gatewayMode = (id) =>
  privateModel(id) ? "qavvi-zdr" : "qavvi-gateway";
export const validGatewayKey = (key) =>
  typeof key === "string" && /^vck_[A-Za-z0-9_-]{16,508}$/.test(key);
