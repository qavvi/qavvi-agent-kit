import { defineConfig } from "vite";

// Bundle the browser implementation used by the Intel quote verifier.
export default defineConfig({
  resolve: { alias: { buffer: "buffer/" } },
});
