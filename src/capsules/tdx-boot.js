import { createHash, randomBytes } from "node:crypto";
import { createTdxVerifier } from "./tdx.js";

export async function verifyTdxBoot(attest, measurements) {
  const verify = createTdxVerifier({ measurements });
  const reportData = createHash("sha512")
    .update("qavvi/capsule-worker-boot-v1")
    .update(randomBytes(32))
    .digest();
  const quote = await attest(reportData);
  if ((await verify({ quote, reportData })) !== true) throw Error();
}
