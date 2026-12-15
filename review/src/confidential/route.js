export const gpuId = "z-ai/glm-5.3-flash";
export const confidentialQuery = "?route=confidential";

export function confidentialChoice(search) {
  const query = new URLSearchParams(search);
  // Only an explicit, recognized alternative can move a new chat off the GPU.
  const alternative =
    !query.has("route") && query.getAll("model").length === 1 &&
    ["general", "coder", "nemotron", "flint"].includes(query.get("model"));
  return alternative ? "" : gpuId;
}

// Keep only the model choice in the link. A refresh must never downgrade
// confidential chat to an ordinary hosted model, even when capacity runs out.
export function modelLocation(href, id, privateChoice) {
  const url = new URL(href);
  if (privateChoice === gpuId) url.searchParams.set("route", "confidential");
  else url.searchParams.delete("route");
  if (privateChoice) url.searchParams.delete("model");
  else url.searchParams.set("model", id);
  if (url.hash === "#choose" || url.hash === "#research") url.hash = "";
  return url;
}
