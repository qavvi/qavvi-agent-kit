# Verify a saved copy of Qavvi Offline

Qavvi no longer distributes this standalone app. These instructions cover previously saved files. Keep the file closed if verification fails.

The downloaded HTML runs code on your device. Check its exact bytes against the [app and model fingerprints](../src/offline-pins.json) in a trusted Agent Kit checkout. A checksum delivered by the same website could change along with the app.

## Check a saved file

1. Use a kit revision you already trust. If someone else supplied the checkout, compare its full commit ID from `git rev-parse HEAD` with a trusted copy and check `git status --short` for local changes. A clean checkout alone cannot establish who published it.
2. Use the existing file on your computer. From the kit root, use Node.js 22 or later. Replace the file path with your own.

   ```sh
   node cli/verify-offline.mjs ~/Downloads/Qavvi-Offline.html
   ```

The [verifier](../cli/verify-offline.mjs) uses only Node built-ins. It checks the exact size and SHA-256 of the file without opening a browser, running the app or fetching a checksum. A match covers the embedded code, worker, WebAssembly, fonts and security policy. The model weights are separate.

## Include a model

Use `--model ID MODEL.gguf` with the model ID from the [pinned catalog](../src/offline-pins.json). The [local model list](../review/src/assistant/local-models.js) and [additional downloads](../review/src/assistant/device-extras.js) map those IDs to names and filenames. The `app` entry always identifies the offline HTML. It cannot be selected as a model.

For example, to check the SmolLM2 135M file and the app together, run

```sh
node cli/verify-offline.mjs --model smol135 ~/Downloads/SmolLM2-135M-Instruct-Q4_K_M.gguf ~/Downloads/Qavvi-Offline.html
```

The original `--general` and `--coder` shortcuts still work. Use one model per check. Rename the path if needed. The expected digest comes from the kit regardless of filename.

```sh
node cli/verify-offline.mjs --general ~/Downloads/Qwen3-0.6B-Q4_K_M.gguf ~/Downloads/Qavvi-Offline.html
node cli/verify-offline.mjs --coder ~/Downloads/qwen2.5-coder-0.5b-instruct-q4_k_m.gguf ~/Downloads/Qavvi-Offline.html
```

The command reads the model in blocks. It does not load it for inference. It reports success only if every requested file matches. Exit code 0 means a match. Code 1 means a mismatch or unreadable input. Code 2 means invalid arguments.

## If the check fails

Keep the files closed. Check that you selected the right model, used regular files instead of symlinks, and saved the HTML without browser modifications. A newer app can differ from an older kit release. Obtain the corresponding trusted kit revision independently. Never replace a pin with a value copied from the failed download.

## What the check proves

The app matches the build pinned by that kit revision at check time. The check does not establish that the software is safe, that the build is current, or that a particular file ran later. Keep verified files in a private folder and recheck them after moving or updating them. A compromised device, browser or kit can defeat this check.

The website source is private. Anyone with a trusted kit can reproduce the byte check. Reproducing the build requires access to the website source and its locked dependencies.
