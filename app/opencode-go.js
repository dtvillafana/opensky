const { randomUUID } = require("node:crypto");
const { version } = require("../package.json");
const { validModel, hasCapability } = require("./providers");
const { WhisperGateway } = require("./vercel");

const base = "https://opencode.ai/inference/go";
const agent = { "User-Agent": "Opensky/" + version };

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

  // The client owns one conversation, including follow-ups and tool rounds.
  headers = { "x-opencode-session": randomUUID() };
}

module.exports = { OpenCodeGo, goModels };
