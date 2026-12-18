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
  license: kit.license,
  private: true,
  type: "module",
  description:
    "Encrypted SOL, SPL and swap reviews and pre-signing checks for Solana wallets.",
  repository: kit.repository,
  homepage: "https://qavvi.xyz/docs?topic=solana",
  engines: { node: ">=22.13" },
  bin: {
    "qavvi-verify-pq-swap": "examples/solana/verify-pq-swap.mjs",
    "qavvi-vault-preview": "cli/mainnet-pilot.mjs",
    "qavvi-capsule-example": "cli/capsule-example.mjs",
    "qavvi-verify-capsule": "cli/verify-solana-capsule.mjs",
    "qavvi-capsule-devnet": "cli/capsule-devnet.mjs",
    "qavvi-capsule-worker": "cli/capsule-tdx-worker.mjs",
  },
  exports: {
    ".": kit.exports["./solana"],
    "./http": kit.exports["./solana/http"],
    "./hosted": kit.exports["./solana/hosted"],
    "./wallet": kit.exports["./solana/wallet"],
    "./archive": kit.exports["./solana/archive"],
    "./review": kit.exports["./solana/review"],
    "./tdx/verify": kit.exports["./solana/tdx/verify"],
    "./tdx": kit.exports["./solana/tdx"],
    "./pq-swap": kit.exports["./solana/pq-swap"],
    "./mainnet": kit.exports["./solana/mainnet"],
    "./pq-settlement": kit.exports["./solana/pq-settlement"],
    "./typed-signers": kit.exports["./solana/typed-signers"],
    "./quote": kit.exports["./solana/quote"],
    "./settlement": kit.exports["./solana/settlement"],
    "./store": kit.exports["./solana/store"],
  },
  dependencies: Object.fromEntries(
    [
      "@phala/dcap-qvl",
      "@noble/hashes",
      "@noble/curves",
      "@noble/post-quantum",
      "bs58",
      "buffer",
    ].map((name) => [name, kit.dependencies[name]]),
  ),
};
const dir = await mkdtemp(join(tmpdir(), "qavvi-sdk-"));
try {
  for (const name of [
    "LICENSE",
    "src/capsules/solana.js",
    "src/capsules/solana.d.ts",
    "src/capsules/archive.js",
    "src/capsules/archive.d.ts",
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
    "src/capsules/pq-swap.js",
    "src/capsules/pq-swap.d.ts",
    "src/capsules/pq-settlement.js",
    "src/capsules/pq-settlement.d.ts",
    "src/capsules/typed-signers.js",
    "src/capsules/typed-signers.d.ts",
    "src/capsules/vector-v1.js",
    "src/capsules/mainnet.js",
    "src/capsules/mainnet.d.ts",
    "src/capsules/mainnet-quote.js",
    "src/capsules/mainnet-quote.d.ts",
    "src/capsules/mainnet-program.js",
    "src/capsules/mainnet-program.d.ts",
    "src/capsules/vault-preview.js",
    "src/capsules/vault-accounts.js",
    "src/capsules/vault-accounts.d.ts",
    "src/capsules/vault-instructions.js",
    "src/capsules/vault-deployment.js",
    "src/capsules/vault-deployment.d.ts",
    "src/capsules/vault-settlement.js",
    "src/capsules/vault-settlement.d.ts",
    "cli/mainnet-pilot.mjs",
    "tests/fixtures/vault-swap.json",
    "programs/vault-tests/tests/pool.json",
    "docs/mainnet-pilot.md",
    "examples/solana/typed-signers.mjs",
    "docs/pq-settlement.md",
    "docs/pq-swaps.md",
    "docs/tdx/qavvi-tdx-measurements-eacac8db5f10a43e95c1f9dd3a399b934e0aa57cfc6ccdbd9877c537599e7bc3.json",
    "examples/solana/verify-pq-swap.mjs",
    "examples/solana/devnet-ml-dsa-swap.json",
    "examples/solana/authorize-swap.mjs",
    "docs/typed-signers.md",
    "src/capsules/quote.js",
    "src/capsules/quote.d.ts",
    "src/capsules/settlement.js",
    "src/capsules/settlement.d.ts",
    "src/capsules/devnet-rpc.js",
    "src/capsules/devnet-run.js",
    "src/capsules/worker-server.js",
    "src/capsules/dstack.js",
    "src/capsules/tdx.js",
    "src/capsules/tdx-verify.js",
    "src/capsules/tdx-verify.d.ts",
    "src/capsules/tdx-boot.js",
    "src/capsules/tdx.d.ts",
    "src/capsules/transfer.js",
    "src/capsules/http.js",
    "src/capsules/hosted.js",
    "src/capsules/hosted.d.ts",
    "src/capsules/http.d.ts",
    "src/capsules/store.js",
    "src/capsules/store.d.ts",
    "shared/sealed.js",
    "docs/capsule-devnet.md",
    "docs/capsule-tdx-worker.md",
    "cli/capsule-devnet.mjs",
    "cli/capsule-tdx-worker.mjs",
    "docs/capsule-tdx.md",
    "docs/capsule-wallet.md",
    "docs/capsule-swaps.md",
    "docs/capsule-check.md",
    "docs/capsule-settlement.md",
    "cli/capsule-example.mjs",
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
