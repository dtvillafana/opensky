const test = require("node:test");
const assert = require("node:assert/strict");
const { version } = require("../package.json");
const { checkKey } = require("../app/connections");
const { OpenCodeGo, goModels } = require("../app/opencode-go");
const {
  availableKey,
  defaults,
  readKey,
  saveConfig,
} = require("../app/providers");

const base = "https://opencode.ai/inference/go";
const key = "oc_sk_synthetic";
const provider = "opencode-go";
const model = defaults[provider];

test("Go checks subscription coverage without sending a prompt or screen", async () => {
  const check = (status) =>
    checkKey(provider, model, key, async (url, init) => {
      assert.equal(url, base + "/v1/usage");
      assert.equal(init.redirect, "error");
      assert.equal(init.body, undefined);
      assert.equal(init.headers.Authorization, "Bearer " + key);
      assert.equal(init.headers["User-Agent"], "Opensky/" + version);
      return new Response(key, { status });
    });
  await check(200);
  await assert.rejects(check(401), /OpenCode Go didn’t accept this key/);
  await assert.rejects(check(403), /active OpenCode Go subscription/);
});

test("Go lists only Chat Completions models with screenshot and tool support", async () => {
  const chat = {
    type: "chat",
    id: model,
    api: { "chat-completions": {} },
    modalities: { input: ["text", "image/jpeg"], output: ["text"] },
    capabilities: { tools: { supported: true } },
  };
  const list = await goModels(async (url, init) => {
    assert.equal(url, base + "/v1/models");
    assert.equal(init.redirect, "error");
    assert.deepEqual(init.headers, { "User-Agent": "Opensky/" + version });
    return Response.json({
      data: [
        chat,
        chat,
        { ...chat, id: "bad id" },
        { ...chat, id: "another" },
        { ...chat, id: "other-api", api: { responses: {} } },
        { ...chat, id: "no-tools", capabilities: {} },
        {
          ...chat,
          id: "no-vision",
          modalities: { input: ["text"], output: ["text"] },
        },
        {
          ...chat,
          id: "invalid",
          modalities: { input: "image/jpeg", output: ["text"] },
        },
        null,
      ],
    });
  });
  assert.deepEqual(list, [{ id: "another" }, { id: model }]);
  for (const response of [
    new Response(null, { status: 503 }),
    Response.json({ data: {} }),
    new Response("private"),
  ])
    await assert.rejects(
      goModels(async () => response),
      /Go model list unavailable/,
    );
});

test("Go keys stay separate and never displace existing provider defaults", () => {
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(s),
    decryptString: (b) => b.toString(),
  };
  const prefs = { provider, model, preferences: "" };
  const saved = saveConfig({}, { ...prefs, key }, storage, {});
  assert.equal(readKey(provider, saved, storage, {}), key);
  assert.equal(readKey("openai", saved, storage, {}), "");
  assert.equal(availableKey({}, { OPENCODE_GO_API_KEY: key }), provider);
  assert.equal(
    availableKey(saved, { TRUSTEDROUTER_API_KEY: "other" }),
    "trustedrouter",
  );
  for (const wrong of [{ key, provider: "openai" }, { key: "sk-proj-example" }])
    assert.throws(
      () => saveConfig({}, { ...prefs, ...wrong }, storage, {}),
      /OpenCode Console/,
    );
  const removed = saveConfig(saved, { ...prefs, remove: true }, storage, {});
  assert.equal(readKey(provider, removed, storage, {}), "");
});

test("Go keeps one session across tool calls and follow-ups, then starts fresh", async () => {
  const sessions = [];
  const answers = [];
  const client = () =>
    new OpenCodeGo(
      key,
      {
        model,
        preferences: "",
        arm() {},
        status() {},
        frame: async () => "data:image/jpeg;base64,AA==",
        act: async (steps) => {
          assert.equal(steps[0].action, "wait");
          return "Waited";
        },
        error: assert.fail,
        done: (answer) => answers.push(answer),
      },
      async (url, init) => {
        assert.equal(url, base + "/openai/v1/chat/completions");
        assert.equal(init.redirect, "error");
        assert.equal(init.headers.Authorization, "Bearer " + key);
        assert.equal(init.headers["User-Agent"], "Opensky/" + version);
        sessions.push(init.headers["x-opencode-session"]);
        const body = JSON.parse(init.body);
        assert.equal(body.model, model);
        assert.equal(body.stream, true);
        if (sessions.length === 1) {
          assert.equal(body.tools[0].function.name, "desktop");
          assert.equal(body.messages.at(-1).content.at(-1).type, "image_url");
          return Response.json({
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  reasoning_content: "test",
                  tool_calls: [
                    {
                      id: "call",
                      type: "function",
                      function: {
                        name: "desktop",
                        arguments: JSON.stringify({
                          steps: [{ action: "wait", effect: "none" }],
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          });
        }
        if (sessions.length === 2) {
          assert.equal(body.messages.at(-2).content, "Waited");
          assert.equal(body.messages.at(-3).reasoning_content, "test");
        }
        return new Response(
          'data: {"choices":[{"delta":{"content":"Ready"},"finish_reason":"stop"}]}\n\n',
          {
            headers: { "Content-Type": "text/event-stream" },
          },
        );
      },
    );
  const first = client();
  await first.ask("Check the build");
  await first.ask("What did I just ask?");
  first.close();
  await client().ask("Read the code");
  assert.deepEqual(answers, ["Ready", "Ready", "Ready"]);
  assert.match(sessions[0], /^[a-f0-9-]{36}$/);
  assert.deepEqual(sessions.slice(0, 3), Array(3).fill(sessions[0]));
  assert.notEqual(sessions[3], sessions[0]);
});
