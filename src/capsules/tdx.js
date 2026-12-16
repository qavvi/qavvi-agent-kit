import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";

import { parseQuote, copyReportData } from "./tdx-verify.js";
export { createTdxVerifier } from "./tdx-verify.js";

const tsm = "/sys/kernel/config/tsm/report";
// Internal guest-agent adapter. This checks framing and binding only. Always
// verify with createTdxVerifier and independently approved pins at the client.
export function parseGuestQuote(bytes, reportData) {
  return parseQuote(bytes, copyReportData(reportData), { fromDevice: true });
}

export async function quoteTdx(reportData) {
  const expected = copyReportData(reportData);
  const dir = `${tsm}/qavvi-${randomUUID()}`;
  try {
    await fs.mkdir(dir);
  } catch {
    throw Error(
      "A writable Linux TSM report directory is required for Intel TDX.",
    );
  }
  try {
    const provider = await fs.readFile(`${dir}/provider`, "utf8");
    if (provider.trim() !== "tdx_guest")
      throw Error("Expected the Linux tdx_guest TSM provider.");
    await fs.writeFile(`${dir}/inblob`, expected, {
      flag: fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
    });
    return parseQuote(await fs.readFile(`${dir}/outblob`), expected, {
      fromDevice: true,
    });
  } finally {
    // Only ever remove the single configfs item created for this request.
    await fs.rmdir(dir);
  }
}
