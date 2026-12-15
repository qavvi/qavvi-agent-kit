import { randomUUID } from "node:crypto";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { assets, cache, readAsset, revision, verifyAsset } from "./assets.mjs";

// Only this explicit setup command downloads public files. Never authorize
// the relay to turn an inference request into an asset download.
async function download(asset) {
  let url = new URL(
    "https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/" +
      revision +
      "/" +
      asset.path,
  );
  const signal = AbortSignal.timeout(120000);
  for (let i = 0; i < 6; i++) {
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      !(
        url.hostname === "huggingface.co" ||
        url.hostname.endsWith(".huggingface.co") ||
        url.hostname.endsWith(".hf.co")
      )
    )
      throw Error();
    const res = await fetch(url, {
      redirect: "manual",
      credentials: "omit",
      signal,
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      await res.body?.cancel();
      const next = res.headers.get("location");
      if (!next) throw Error();
      url = new URL(next, url);
      continue;
    }
    if (res.status !== 200 || !res.body) throw Error();
    const data = new Uint8Array(asset.size);
    let offset = 0;
    for await (const chunk of res.body) {
      if (offset + chunk.length > asset.size) throw Error();
      data.set(chunk, offset);
      offset += chunk.length;
    }
    return verifyAsset(asset, data.subarray(0, offset));
  }
  throw Error();
}

async function install(asset) {
  try {
    await readAsset(asset);
    return;
  } catch {}
  const bytes = await download(asset);
  const target = join(cache, asset.path);
  const tmp = target + "." + randomUUID() + ".part";
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  try {
    await writeFile(tmp, bytes, { flag: "wx", mode: 0o600 });
    await rename(tmp, target);
    await readAsset(asset);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

for (const asset of assets) {
  try {
    await install(asset);
    console.log("Verified " + asset.path);
  } catch {
    console.error(
      "Cannot download or verify " +
        asset.path +
        ". Check HTTPS connectivity and the local cache.",
    );
    process.exitCode = 1;
    break;
  }
}
