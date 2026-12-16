import {
  privateModel,
  gatewayMode,

} from "../../shared/private-models.js";
import {
  openResponse,
  sealRequest,
  verifyEvidence,
  verifyManifest,
} from "../../shared/sealed.js";

// The host cannot choose its own trust anchor. Match this pin independently in
// the public agent kit. A browser still trusts the delivered application code.
const localPin = import.meta.env?.DEV && import.meta.env?.VITE_QAVVI_DEV_PIN;
export const gatewayPin =
  localPin ||
  "c83f88181a75c57e34567cb1a1b32cf9f75d853bc99be8af1c7c053e488a1ede";
export const sealedBase = "https://qavvi.xyz/api/sealed/v1";
export const defaultModel = "nvidia/nemotron-3.5-lightning-free";
export const gatewayModels = [defaultModel, "recursive/flint-v1.1"];

async function invoke(path, signal, body) {
  signal.throwIfAborted();
  const res = await fetch("/api/sealed/v1/" + path, {
    method: body ? "POST" : "GET",
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    signal,
    ...(body
      ? {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      : {}),
  });
  if (!res.headers.get("content-type")?.startsWith("application/json"))
    throw Error("Unexpected gateway response. No alternate route was used.");
  return { status: res.status, data: await res.json() };
}

function checked({ status, data }) {
  if (status === 200) return data;
  if (data?.error?.code === "private_access")
    throw Error(
      "This model is unavailable. Try an included or on-device model.",
    );
  if (data?.error?.code === "private_unavailable")
    throw Error(
      "Could not confirm the private route or its reply. No alternate model was used.",
    );
  if (data?.error?.code === "private_limit") throw Error("The sponsored message limit has been reached. Choose a free or on-device model.");
  if (status === 429) throw Error("The route is busy. Try again in a minute.");
  if (status === 409) throw Error("This request was already used.");
  if (data?.error?.code === "sensitive_input")
    throw Error(
      "The gateway detected sensitive text. Redact it and try again.",
    );
  if (data?.error?.code === "output_limit_reached")
    throw Error(
      "The model used its token limit before answering. Simplify the request or ask one question at a time.",
    );
  if (status === 400)
    throw Error(
      "The gateway rejected this request. Check the input and your clock.",
    );
  throw Error("The sealed route is unavailable. No alternate route was used.");
}

/**
 * @param {{model:string,messages:object[],max_tokens?:number,gatewayKey?:string}} input
 * @param {AbortSignal} signal
 * @param {(step:string,request?:{ciphertext:string})=>void} [onStep]
 * @param {boolean} [tamper]
 */
export async function requestSealed(
  { model, messages, max_tokens = 1024, gatewayKey },
  signal,
  onStep = () => {},
  tamper = false,
) {
  const pin = gatewayPin;
  const premium = privateModel(model);
  if (!premium && !gatewayModels.includes(model))
    throw Error("Unsupported gateway model.");
  if (gatewayKey !== undefined) throw Error("User keys are not accepted.");
  const payload = structuredClone({
    messages,
    max_tokens,

  });
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(57000)]);
  onStep("identity");
  const manifest = checked(
    await invoke("manifest?model=" + encodeURIComponent(model), deadline),
  );
  await verifyManifest(manifest, pin);
  if (manifest.model !== model || manifest.mode !== gatewayMode(model))
    throw Error("The verified destination differs from your selection.");
  onStep("encrypt");
  const { request, session } = await sealRequest(manifest, pin, payload);
  if (tamper) {
    // The test mutates real ciphertext, using only the synthetic prompt below.
    const c = request.ciphertext;
    request.ciphertext = (c[0] === "A" ? "B" : "A") + c.slice(1);
  }
  onStep("deliver", request);
  const result = await invoke("completions", deadline, { manifest, request });
  if (tamper) {
    if (
      result.status !== 400 ||
      result.data?.error?.code !== "invalid_envelope"
    )
      throw Error("Could not confirm rejection of the altered request.");
    return { rejected: true };
  }
  const reply = checked(result);
  onStep("verify");
  const { payload: response, evidence } = await openResponse(session, reply);
  const choice = response?.choices?.[0];
  const output = choice?.message?.content;
  if (
    response?.model !== model ||
    choice?.message?.role !== "assistant" ||
    typeof output !== "string" ||
    !output.trim() ||
    !["stop", "length"].includes(choice.finish_reason)
  )
    throw Error("Invalid signed response.");
  deadline.throwIfAborted();
  return { output, evidence, limited: choice.finish_reason === "length" };
}

export const checkReceipt = (evidence, pin = gatewayPin) =>
  verifyEvidence(evidence, pin);
export function testAlteration(signal, onStep) {
  return requestSealed(
    {
      model: defaultModel,
      messages: [{ role: "user", content: "Qavvi integrity test." }],
      max_tokens: 16,
    },
    signal,
    onStep,
    true,
  );
}
