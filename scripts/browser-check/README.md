# Offline browser check

Use Node.js 22.13 or newer and npm. From the Agent Kit root, pack a trusted local SDK and install the optional browser tools outside the repository. This one-time setup downloads Chromium and warms the npm cache for the SDK dependencies.

```sh
node scripts/pack-capsules.mjs
sdk="$PWD/qavvi-capsules-$(node -p 'require("./package.json").version').tgz"
tools="$(mktemp -d)"
npm install --prefix "$tools" --no-audit --no-fund esbuild@0.28.2 playwright@1.62.1
"$tools/node_modules/.bin/playwright" install chromium
npm install --prefix "$tools/cache" --ignore-scripts --no-audit --no-fund "$sdk"
```

Run the check offline with the tarball path and the tools directory. To reuse a compatible Chromium executable, set `CHROMIUM_EXECUTABLE_PATH` and skip the browser download.

```sh
node scripts/browser-check/check.mjs "$sdk" "$tools"
```

The check installs the tarball into a fresh temporary application with npm offline and lifecycle scripts disabled. A missing cache entry fails the check. It bundles the public modules with esbuild and rejects browser imports of the server payment client and both the SQLite and PostgreSQL order stores.

Node signs a fixture approval with two disposable ML-DSA-65 keys and clears the secret key buffers. Offline Chromium checks the public mint snapshot, both signatures, tampering and expiry. It compares the unsigned USDC message byte for byte with Node and rejects an amount mismatch before any network request. The fixture uses a fixed clock, example accounts and a synthetic blockhash. No wallet, RPC, hardware service or transaction submission is involved.

Chromium also loads the [checkout client](../../examples/solana/merchant) against the packed SDK. An intercepted HTTPS origin runs requests through the actual merchant handler with a temporary test session and a fixture ledger. The browser must recover the right receipt and reject a substituted signature, altered Explorer URL, redirect or expired session. No request may reach an external site.
