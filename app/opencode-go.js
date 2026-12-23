const { randomUUID } = require("node:crypto");
const { version } = require("../package.json");
const { modelTool, usesReference } = require("./commands");
const { detailActions, detailPrompt, InvalidDetailBatch } = require("./zoom");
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

  payload(messages, dialogue, view, correcting) {
    const body = super.payload(messages, dialogue);
    if (!body.tools) return body;
    const fn = body.tools[0].function;
    // The full desktop schema offers batches, typing and more zooms.
    // None of those are valid on a close-up.
    if (view?.region) {
      fn.description = detailPrompt;
      const { steps } = modelTool().parameters.properties;
      const { x, y, w, h, effect } = steps.items.properties;
      const detail = {
        ...steps,
        maxItems: 1,
        items: {
          ...steps.items,
          properties: {
            action: { type: "string", enum: detailActions },
            x,
            y,
            w,
            h,
            effect,
            text: { type: "string", description: "Label or annotation" },
          },
        },
      };
      fn.parameters = { ...fn.parameters, properties: { steps: detail } };
    } else if (view && !view.canZoom) {
      const { description, parameters } = modelTool(this);
      fn.description = description;
      fn.parameters = parameters;
    } else if (typeof this.zoom === "function") {
      fn.description =
        "Zoom is a single read-only step. Never request two zooms together or combine zoom with other actions. " +
        fn.description;
    }
    if (correcting && !view?.region) {
      const { steps } = fn.parameters.properties;
      fn.description =
        "Send exactly one step or answer in text. Never combine actions in this correction.";
      fn.parameters = {
        ...fn.parameters,
        properties: { steps: { ...steps, maxItems: 1 } },
      };
    }
    fn.description += ` ${rectangles}`;
    return body;
  }

  // Only called for a rejected plan, before any requested crop or input runs.
  static correction(error, steps, view) {
    if (
      (error.message !== "Invalid region" &&
        !(error instanceof InvalidDetailBatch)) ||
      !Array.isArray(steps) ||
      steps.some(usesReference)
    )
      return;
    if (view.region)
      return "This is already a close-up. Answer in text or use wait alone to return to the full screen.";
    const zoom = !view.canZoom
      ? "No zoom requests remain."
      : 'Choose just ONE area. For zoom send exactly one step with only action, x, y, w, h and effect "none". Use integers with w and h from 10 to 500.';
    return `Invalid rectangle. ${rectangles} ${zoom} Answer in text if unsure.`;
  }

  // The client owns one conversation, including follow-ups and tool rounds.
  headers = { "x-opencode-session": randomUUID() };
}

module.exports = { OpenCodeGo, goModels };
