import { deviceExtras } from "./device-extras.js";

// Public Q4_K_M GGUF files. Each revision, size and SHA-256 is pinned.
// Read these from the registry only. URL parameters can select an ID, never a file.
export const localModels = Object.freeze({
  general: {
    template: "qwen3",
    name: "Qwen3 0.6B",
    short: "Qwen3",
    use: "Everyday chat",
    size: "397 MB",
    source: "https://huggingface.co/unsloth/Qwen3-0.6B-GGUF",
    path: "/resolve/50968a4468ef4233ed78cd7c3de230dd1d61a56b/Qwen3-0.6B-Q4_K_M.gguf",
    digest: "ac2d97712095a558e31573f62f466a3f9d93990898b0ec79d7c974c1780d524a",
    bytes: 396705472,
  },
  coder: {
    template: "chatml",
    name: "Qwen2.5 Coder 0.5B",
    short: "Qwen Coder",
    use: "Code assistance",
    size: "491 MB",
    source: "https://huggingface.co/Qwen/Qwen2.5-Coder-0.5B-Instruct-GGUF",
    path: "/resolve/ebb2015119c907b064c512bf053e945850b5875f/qwen2.5-coder-0.5b-instruct-q4_k_m.gguf",
    digest: "1d9614638d18024d0fbb36575a15f1302a3adf044df10345688ec4f6e1c4ff32",
    bytes: 491400064,
  },
  smol135: {
    template: "chatml",
    name: "SmolLM2 135M",
    short: "Smol 135M",
    use: "Quick prompts",
    size: "105 MB",
    source: "https://huggingface.co/bartowski/SmolLM2-135M-Instruct-GGUF",
    path: "/resolve/09816acd5d99df7be770d85ea30822623dab342c/SmolLM2-135M-Instruct-Q4_K_M.gguf",
    digest: "2e8040ceae7815abe0dcb3540b9995eaa1fa0d2ca9e797d0a635ae4433c68c2d",
    bytes: 105454432,
  },
  lfm350: {
    template: "lfm2",
    name: "LFM2.5 350M",
    short: "LFM 350M",
    use: "Extract details",
    size: "229 MB",
    source: "https://huggingface.co/LiquidAI/LFM2.5-350M-GGUF",
    path: "/resolve/657e078c94084481950a2d555a941481f715536b/LFM2.5-350M-Q4_K_M.gguf",
    digest: "7e6f72643caafc9a68256686638c4d7916f2cec76d1df478d4c3ddcd95a6aed4",
    bytes: 229312224,
  },
  smol360: {
    template: "chatml",
    name: "SmolLM2 360M",
    short: "Smol 360M",
    use: "Short drafts",
    size: "271 MB",
    source: "https://huggingface.co/bartowski/SmolLM2-360M-Instruct-GGUF",
    path: "/resolve/7be6f65f1db715fe5dc5a4634c0d459b4eed42ec/SmolLM2-360M-Instruct-Q4_K_M.gguf",
    digest: "2fa3f013dcdd7b99f9b237717fa0b12d75bbb89984cc1274be1471a465bac9c2",
    bytes: 270590880,
  },
  qwen05: {
    template: "chatml",
    name: "Qwen2.5 0.5B",
    short: "Qwen 0.5B",
    use: "Multilingual chat",
    size: "491 MB",
    source: "https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF",
    path: "/resolve/9217f5db79a29953eb74d5343926648285ec7e67/qwen2.5-0.5b-instruct-q4_k_m.gguf",
    digest: "74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db",
    bytes: 491400032,
  },
  lfm12: {
    template: "lfm2",
    name: "LFM2.5 1.2B",
    short: "LFM 1.2B",
    use: "Summaries and rewriting",
    size: "731 MB",
    source: "https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct-GGUF",
    path: "/resolve/8ed288026e23958ad9dfa92d53ed773a8eee7125/LFM2.5-1.2B-Instruct-Q4_K_M.gguf",
    digest: "b1b3de114215d9507409a662a501a631095a479a419584e8a2ded6304b19b4f5",
    bytes: 730895168,
  },
  math15: {
    template: "chatml",
    name: "Qwen2.5 Math 1.5B",
    short: "Qwen Math",
    use: "Math problems",
    size: "986 MB",
    source: "https://huggingface.co/bartowski/Qwen2.5-Math-1.5B-Instruct-GGUF",
    path: "/resolve/951ed2aea09c43e331c612e74d83e4a23ca98e3b/Qwen2.5-Math-1.5B-Instruct-Q4_K_M.gguf",
    digest: "9614a50f03c897028920ca0dc4365da570bf587f9ee7768261216fe370b37e8e",
    bytes: 986048832,
  },
  coder15: {
    template: "chatml",
    name: "Qwen2.5 Coder 1.5B",
    short: "Coder 1.5B",
    use: "Code and debugging",
    size: "1.12 GB",
    source: "https://huggingface.co/Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF",
    path: "/resolve/f86cb2c1fa58255f8052cc32aeede1b7482d4361/qwen2.5-coder-1.5b-instruct-q4_k_m.gguf",
    digest: "cc324af070c2ecbfd324a30884d2f951a7ff756aba85cb811a6ec436933bb046",
    bytes: 1117320768,
  },
  qwen17: {
    template: "qwen3",
    name: "Qwen3 1.7B",
    short: "Qwen3 1.7B",
    use: "Longer answers",
    size: "1.11 GB",
    source: "https://huggingface.co/unsloth/Qwen3-1.7B-GGUF",
    path: "/resolve/d7f544eead698dbd1f15126ef60b45a1e1933222/Qwen3-1.7B-Q4_K_M.gguf",
    digest: "b139949c5bd74937ad8ed8c8cf3d9ffb1e99c866c823204dc42c0d91fa181897",
    bytes: 1107409472,
  },
  ...deviceExtras,
});
for (const model of Object.values(localModels)) Object.freeze(model);

/** @typedef {keyof typeof localModels} LocalId */
export const localIds = Object.freeze(
  /** @type {LocalId[]} */ (Object.keys(localModels)),
);

/** @param {string} id @returns {id is LocalId} */
export function isLocal(id) {
  return Object.hasOwn(localModels, id);
}

/** @param {string} id */
export function isCoder(id) {
  return id === "coder" || id === "coder15";
}
