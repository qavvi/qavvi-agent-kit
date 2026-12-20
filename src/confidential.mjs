// A Node application can use the same verified route as the local relay
// directly. There is no host override, static token or cleartext mode.
import { z } from "zod";
import { isGpuModel } from "../review/shared/gpu-models.js";
import { directChat, maxBody, prepareChat } from "./relay/chat.mjs";
import { confidentialChat, verifyHardware } from "./relay/confidential.mjs";
import { MossAccessError } from "./relay/wire.mjs";

const settings = z.strictObject({
  model: z.string().refine(isGpuModel),
  maxCalls: z.number().int().min(1).max(100),
  getMossAccessToken: z
    .custom((value) => typeof value === "function")
    .optional(),
});

function validated(schema, input, reason) {
  // Surface only fixed error messages. Neither validation details nor
  // provider errors belong in applications' exception logs.
  try {
    const parsed = schema.safeParse(input);
    if (parsed.success) return parsed.data;
  } catch {}
  throw new TypeError(reason);
}

export function createConfidentialClient(options) {
  const [major, minor, patch] = process.versions.node.split(".").map(Number);
  if (
    major < 24 ||
    (major === 24 && (minor < 22 || (minor === 22 && patch < 1)))
  )
    throw Error("Use Node.js 24.22.1 or later for confidential inference.");
  const { model, maxCalls, getMossAccessToken } = validated(
    settings,
    options,
    "Choose a supported model, maxCalls from 1 to 100 and an optional getMossAccessToken callback.",
  );
  let remaining = maxCalls;
  let busy = false;

  async function run(request) {
    if (busy) throw Error("A confidential operation is already in progress.");
    if (request && remaining === 0)
      throw Error("Confidential call limit reached.");
    // Reserve before any network I/O. Failure after dispatch can consume
    // remote allowance, so a failed attempt cannot be silently redeemed.
    busy = true;
    if (request) remaining--;
    try {
      if (!request) return await verifyHardware(model);
      const signal = AbortSignal.timeout(100000);
      const result = await confidentialChat(
        request,
        signal,
        getMossAccessToken,
      );
      signal.throwIfAborted();
      return result;
    } catch (error) {
      if (error instanceof MossAccessError)
        throw new MossAccessError(error.status);
      throw Error(
        request
          ? "No verified reply. Check quota and hardware availability before another attempt."
          : "Could not verify the confidential gateway and workers.",
      );
    } finally {
      busy = false;
    }
  }

  return Object.freeze({
    model,
    get remaining() {
      return remaining;
    },
    verify: () => run(),
    async chat(input) {
      // The shared strict schema creates a fresh snapshot. Setting the
      // model here prevents caller input from switching the selected route.
      const body = validated(
        directChat,
        input,
        "Expected bounded text messages and supported chat settings.",
      );
      const payload = { ...body, model };
      if (Buffer.byteLength(JSON.stringify(payload)) > maxBody)
        throw new TypeError(
          "Confidential chat request exceeds the JSON limit.",
        );
      const prepared = prepareChat(payload);
      if (!prepared) throw new TypeError("Invalid confidential model.");
      return run(prepared);
    },
  });
}
