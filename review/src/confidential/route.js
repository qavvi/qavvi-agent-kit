import { gpuId, isGpuModel } from "../../shared/gpu-models.js";
import { isLocal } from "../assistant/local-models.js";
export { gpuId };
export const confidentialQuery = "?route=confidential";

export function confidentialChoice(search) {
  const query = new URLSearchParams(search);
  const model = query.get("model") ?? "";
  // Only an explicit, recognized alternative can move a new chat off the GPU.
  const alternative =
    !query.has("route") &&
    !query.has("gpu") &&
    query.getAll("model").length === 1 &&
    (isLocal(model) || ["nemotron", "flint"].includes(model));
  if (
    query.getAll("route").length === 1 &&
    query.get("route") === "confidential" &&
    query.getAll("gpu").length === 1 &&
    !query.has("model") &&
    isGpuModel(query.get("gpu"))
  )
    return query.get("gpu") ?? gpuId;
  return alternative ? "" : gpuId;
}

// Keep only the model choice in the link. A refresh must never downgrade
// confidential chat to an ordinary hosted model, even when capacity runs out.
export function modelLocation(href, id, privateChoice) {
  const url = new URL(href);
  url.searchParams.delete("gpu");
  if (isGpuModel(privateChoice)) {
    url.searchParams.set("route", "confidential");
    if (privateChoice !== gpuId) url.searchParams.set("gpu", privateChoice);
  } else url.searchParams.delete("route");
  if (privateChoice) url.searchParams.delete("model");
  else url.searchParams.set("model", id);
  if (url.hash === "#choose" || url.hash === "#research") url.hash = "";
  return url;
}
