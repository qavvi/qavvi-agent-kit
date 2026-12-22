// Public model policy shared by the browser, relay and receipt verifier.
// Rates are ceilings in nano-USD per token. Studio accepts one inline JPEG only on reviewed vision routes.
export const gpuId = "z-ai/glm-5.3-flash";
export const deepseekId = "deepseek-ai/DeepSeek-V4.1-Flash-1017";
export const deepseek1214Id = "deepseek-ai/DeepSeek-V4.1-Flash-1214";
export const qwenResearchId = "Qwen/Qwen3.8-27B-abliterated";
export const deepseekResearchId = "deepseek-ai/DeepSeek-V4.1-Flash-1017-abliterated";
export const deepseek1214ResearchId = "deepseek-ai/DeepSeek-V4.1-Flash-1214-abliterated";

const deepseekLimits = {
  vision: false,
  directAnswer: false,
  workerCount: 2,
  contextLength: 1_048_576,
  maxOutputLength: 1_048_576,
  inputRate: 300,
  outputRate: 1_200,
  reservationCount: 3,
};

export const gpuModels = Object.freeze([
  Object.freeze({
    id: gpuId,
    name: "GLM 5.3 Flash",
    short: "GLM 5.3",
    vision: true,
    directAnswer: false,
    workerCount: 2,
    contextLength: 1_048_576,
    maxOutputLength: 1_048_576,
    inputRate: 80,
    outputRate: 500,
  }),
  Object.freeze({
    id: "Qwen/Qwen3.6-35B-A3B-FP8",
    name: "Qwen 3.6 35B",
    short: "Qwen 3.6",
    vision: false,
    directAnswer: true,
    workerCount: 1,
    contextLength: 262_144,
    maxOutputLength: 8_192,
    inputRate: 170,
    outputRate: 1_100,
  }),
  Object.freeze({
    id: "Qwen/Qwen3-VL-30B-A3B-Instruct",
    name: "Qwen3 VL 30B",
    short: "Qwen3 VL",
    vision: true,
    directAnswer: false,
    workerCount: 1,
    contextLength: 16_384,
    maxOutputLength: 8_192,
    inputRate: 150,
    outputRate: 550,
  }),
  Object.freeze({
    id: "Qwen/Qwen3.8-27B",
    name: "Qwen 3.8 27B",
    short: "Qwen 3.8",
    vision: true,
    directAnswer: true,
    workerCount: 2,
    contextLength: 262_144,
    maxOutputLength: 65_536,
    inputRate: 40,
    outputRate: 1_350,
  }),
  Object.freeze({
    ...deepseekLimits,
    id: deepseekId,
    name: "DeepSeek V4.1 Flash 1017",
    short: "DeepSeek 1017",
  }),
  Object.freeze({
    ...deepseekLimits,
    id: deepseek1214Id,
    name: "DeepSeek V4.1 Flash 1214",
    short: "DeepSeek 1214",
  }),
  // Research variants require an explicit model choice. Never use as a fallback.
  Object.freeze({
    id: qwenResearchId,
    name: "Qwen 3.8 27B Research",
    short: "Qwen Research",
    vision: false,
    directAnswer: false,
    workerCount: 2,
    contextLength: 262_144,
    maxOutputLength: 65_536,
    inputRate: 40,
    outputRate: 1_350,
  }),
  Object.freeze({
    ...deepseekLimits,
    id: deepseek1214ResearchId,
    name: "DeepSeek V4.1 Flash 1214 Research",
    short: "1214 Research",
  }),
  Object.freeze({
    ...deepseekLimits,
    id: deepseekResearchId,
    name: "DeepSeek V4.1 Flash 1017 Research",
    short: "1017 Research",
  }),
]);

export function usesSnp(id) {
  return id === deepseek1214Id || id === deepseek1214ResearchId;
}

export function isResearchModel(id) {
  return id === qwenResearchId || id === deepseekResearchId || id === deepseek1214ResearchId;
}

export function isDeepseekModel(id) {
  return id === deepseekId || id === deepseekResearchId || usesSnp(id);
}

export function getGpuModel(id) {
  return gpuModels.find((model) => model.id === id);
}

export function isGpuModel(id) {
  return getGpuModel(id) !== undefined;
}
