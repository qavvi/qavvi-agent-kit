// Build the small, installable SDK from an explicit allowlist of Agent Kit sources.
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";

const root = fileURLToPath(new URL("../", import.meta.url));
const kit = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const sdk = {
  name: "@qavvi/capsules",
  version: kit.version,
  private: true,
  type: "module",
  description:
    "Encrypted SOL, SPL and swap reviews and pre-signing checks for Solana wallets.",
  repository: kit.repository,
  homepage: "https://qavvi.xyz/docs?topic=solana",
  engines: { node: ">=22.13" },
  bin: { "qavvi-verify-capsule": "cli/verify-solana-capsule.mjs" },
  exports: {
    ".": kit.exports["./solana"],
    "./http": kit.exports["./solana/http"],
    "./wallet": kit.exports["./solana/wallet"],
    "./review": kit.exports["./solana/review"],
    "./tdx": kit.exports["./solana/tdx"],
    "./store": kit.exports["./solana/store"],
  },
  dependencies: Object.fromEntries(
    [
      "@phala/dcap-qvl",
      "@noble/hashes",
      "@noble/curves",
      "@noble/post-quantum",
      "bs58",
    ].map((name) => [name, kit.dependencies[name]]),
  ),
};
const dir = await mkdtemp(join(tmpdir(), "qavvi-sdk-"));
try {
  for (const name of [
    "src/capsules/solana.js",
    "src/capsules/solana.d.ts",
    "src/capsules/review.js",
    "src/capsules/review.d.ts",
    "src/capsules/compare.js",
    "src/capsules/compare.d.ts",
    "src/capsules/wallet.js",
    "src/capsules/wallet.d.ts",
    "src/capsules/wire.js",
    "src/capsules/token.js",
    "src/capsules/token.d.ts",
    "src/capsules/swap.js",
    "src/capsules/swap.d.ts",
    "src/capsules/tdx.js",
    "src/capsules/tdx.d.ts",
    "src/capsules/transfer.js",
    "src/capsules/http.js",
    "src/capsules/http.d.ts",
    "src/capsules/store.js",
    "src/capsules/store.d.ts",
    "shared/sealed.js",
    "docs/capsule-tdx.md",
    "docs/capsule-wallet.md",
    "docs/capsule-check.md",
    "cli/verify-solana-capsule.mjs",
  ]) {
    await mkdir(join(dir, dirname(name)), { recursive: true });
    await copyFile(join(root, name), join(dir, name));
  }
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify(sdk, null, 2) + "\n",
  );
  await copyFile(join(root, "docs/solana-capsules.md"), join(dir, "README.md"));
  execFileSync(
    "npm",
    ["pack", "--ignore-scripts", "--pack-destination", root],
    { cwd: dir, stdio: "inherit" },
  );
} finally {
  await rm(dir, { recursive: true, force: true });
}
