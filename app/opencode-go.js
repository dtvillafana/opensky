const { randomUUID } = require("node:crypto");
const { version } = require("../package.json");
const { usesReference } = require("./commands");
const { validModel, hasCapability } = require("./providers");
const { WhisperGateway } = require("./vercel");

const base = "https://opencode.ai/inference/go";
const agent = { "User-Agent": "Opensky/" + version };
const rectangles =
  "For rectangles, give the top left as x,y and the positive width and height as w,h. Use 0 to 1000 on each axis, never pixels. Both x+w and y+h must be at most 1000.";

async function goModels(request = fetch) {
  const response = await request(base + "/v1/models", {
    headers: agent,
    signal: AbortSignal.timeout(8000),
    redirect: "error",
  });
  const catalog = response.ok && (await response.json().catch(() => null));
  if (!Array.isArray(catalog?.data))
    throw Error("OpenCode Go model list unavailable.");
  const ids = new Set();
  for (const model of catalog.data) {
    // Go also serves models that require Responses, Messages or Gemini.
    if (
      validModel("opencode-go", model?.id) &&
      model.type === "chat" &&
      model.api?.["chat-completions"] &&
      model.capabilities?.tools?.supported === true &&
      hasCapability(model.modalities?.input, "image/jpeg") &&
      hasCapability(model.modalities?.output, "text")
    )
      ids.add(model.id);
  }
  return [...ids].sort().map((id) => ({ id }));
}

class OpenCodeGo extends WhisperGateway {
  static label = "OpenCode Go";
  static stream = true;
  static endpoint = base + "/openai/v1/chat/completions";
  static usage = base + "/v1/usage";
  static headers = agent;

  // Only called for a rejected plan, before any requested crop or input runs.
  static correction(error, steps, view) {
    if (
      error.message !== "Invalid region" ||
      !Array.isArray(steps) ||
      steps.some(usesReference)
    )
      return;
    if (view.region)
      return "This is already a close-up. Answer in text or use wait alone to return to the full screen.";
    const zoom =
      view.count >= 3
        ? "No zoom requests remain."
        : 'For zoom send exactly one step with only action, x, y, w, h and effect "none". Use integers with w and h from 10 to 500.';
    return `Invalid rectangle. ${rectangles} ${zoom} Answer in text if unsure.`;
  }

  payload(...args) {
    const body = super.payload(...args);
    if (body.tools)
      body.tools[0].function.description += ` ${rectangles} Never zoom inside a close-up.`;
    return body;
  }

  // The client owns one conversation, including follow-ups and tool rounds.
  headers = { "x-opencode-session": randomUUID() };
}

module.exports = { OpenCodeGo, goModels };
