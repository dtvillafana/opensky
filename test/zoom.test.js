const test = require("node:test");
const assert = require("node:assert/strict");
const { CustomGateway } = require("../app/vercel");
const { OpenAI } = require("../app/openai");
const { OpenCodeGo } = require("../app/opencode-go");
const { View, validRegion } = require("../app/zoom");
const LocalVision = require("../app/local-vision");
const { tool, validate } = require("../app/commands");

const picture = (text) =>
  "data:image/jpeg;base64," + Buffer.from(text).toString("base64");
const full = picture("full");
const updated = picture("same sample as the close-up");
const closeup = picture("close-up");
const region = { x: 600, y: 250, w: 200, h: 150 };
const zoom = { action: "zoom", ...region, effect: "none" };
const click = { action: "click", x: 500, y: 200, effect: "none" };
const mapped = { ...click, x: 700, y: 280 };

function setup() {
  const log = {
    frames: 0,
    actions: [],
    zooms: [],
    done: [],
    errors: [],
    observed: [],
  };
  return {
    log,
    callbacks: {
      model: "vision",
      baseUrl: "https://example.com/v1",
      arm() {},
      cancel() {},
      status() {},
      frame: async () => {
        log.frames++;
        return full;
      },
      zoom: async (box, source) => {
        log.zooms.push({ box, source });
        return { image: closeup, frame: updated, region };
      },
      observe: async (frame, share = true) => {
        log.observed.push({ frame, share });
        // A close-up must never include hints in another coordinate space.
        return "Full-screen hints";
      },
      bind: (frame) => (steps) => {
        log.actions.push({ frame, steps });
      },
      act: assert.fail,
      error: (message) => log.errors.push(message),
      done: (answer) => log.done.push(answer),
    },
  };
}

function chat(steps, id) {
  const message = steps
    ? {
        role: "assistant",
        tool_calls: [
          {
            id: String(id),
            type: "function",
            function: { name: "desktop", arguments: JSON.stringify({ steps }) },
          },
        ],
      }
    : { role: "assistant", content: "Finished" };
  return Response.json({ choices: [{ message }] });
}

test("model tools need a known effect on every step before the first action", async () => {
  for (const effect of [undefined, null, "unknown", 0]) {
    const { callbacks, log } = setup();
    const client = new CustomGateway("", callbacks, async () =>
      chat([click, { action: "press", text: "Enter", effect }], "bad"),
    );
    await client.ask("Select the item and continue");
    assert.deepEqual(log.actions, []);
    assert.deepEqual(log.errors, ["The model sent an invalid response."]);
    client.close();
  }
  // A built-in command does not come from the model's tool protocol.
  assert.doesNotThrow(() => validate([{ action: "scroll", dy: 300 }]));
});

test("only a close-up is sent while the desktop stays bound to the matching full frame", async () => {
  const { callbacks, log } = setup();
  const requests = [];
  const client = new CustomGateway("", callbacks, async (_, init) => {
    requests.push(JSON.parse(init.body));
    return chat([[zoom], [click]][requests.length - 1], requests.length);
  });
  await client.ask("Check the small icon");
  assert.deepEqual(log.errors, []);
  assert.deepEqual(log.done, ["Finished"]);
  assert.deepEqual(log.zooms, [{ box: region, source: full }]);
  assert.deepEqual(log.actions, [{ frame: updated, steps: [mapped] }]);
  assert.equal(log.frames, 2);
  assert.deepEqual(log.observed[1], { frame: updated, share: false });
  const [start, detail, end] = requests;
  assert.match(JSON.stringify(start.tools), /"zoom"/);
  assert.deepEqual(detail.messages.at(-1).content.at(-1).image_url, {
    url: closeup,
  });
  assert.match(detail.messages.at(-1).content[0].text, /close-up/i);
  assert(!JSON.stringify(detail).includes(updated));
  assert(!JSON.stringify(detail).includes("Full-screen hints"));
  assert(!JSON.stringify(detail).includes(full));
  assert.equal(end.messages.at(-1).content.at(-1).image_url.url, full);
  assert(!JSON.stringify(end).includes(closeup));
  assert(!JSON.stringify(client.history).includes(closeup));
  assert(!JSON.stringify(tool).includes('"zoom"'));
  assert.throws(() => validate([zoom]), /Unsupported action/);
  client.close();
});

test("a Responses turn can answer after a zoom without dispatching any actions", async () => {
  const { callbacks, log } = setup();
  const requests = [];
  const client = new OpenAI("", callbacks, async (_, init) => {
    requests.push(JSON.parse(init.body));
    const item =
      requests.length === 1
        ? {
            type: "function_call",
            name: "desktop",
            call_id: "one",
            arguments: JSON.stringify({ steps: [zoom] }),
          }
        : { type: "message", content: [{ type: "output_text", text: "Save" }] };
    const event = {
      type: "response.completed",
      response: { status: "completed", output: [item] },
    };
    return new Response("data: " + JSON.stringify(event) + "\n\n");
  });
  await client.ask("Read the tiny button");
  assert.deepEqual(log.errors, []);
  assert.deepEqual(log.done, ["Save"]);
  assert.deepEqual(log.actions, []);
  assert.match(JSON.stringify(requests[0].tools), /"zoom"/);
  assert.equal(requests[1].store, false);
  assert.deepEqual(requests[1].input.at(-1).content.at(-1), {
    type: "input_image",
    image_url: closeup,
  });
  assert(!JSON.stringify(requests[1]).includes(updated));
  assert(!JSON.stringify(requests[1]).includes(full));
  client.close();
});

test("zoom is opt-in, bounded, read-only and always a separate request", async () => {
  const { callbacks, log } = setup();
  const unsupported = { ...callbacks, zoom: undefined };
  assert.equal(
    new CustomGateway("", unsupported).payload([]).tools[0].function
      .description,
    tool.description,
  );
  const view = new View(unsupported);
  await view.read(() => true);
  assert.throws(() => view.resolve([zoom]), /Invalid region/);
  assert.equal(validRegion(null), false);
  assert.equal(validRegion({ x: 990, y: 500, w: 10, h: 500 }), true);
  for (const steps of [
    [click, zoom],
    [zoom, click],
    [zoom, zoom],
    ...[
      { x: -1 },
      { x: 1.5 },
      { y: "1" },
      { x: 801 },
      { y: 851 },
      { w: 9 },
      { h: 501 },
      { w: null },
      { x: NaN },
      { effect: undefined },
      { effect: "send" },
      { text: "hidden" },
    ].map((patch) => [{ ...zoom, ...patch }]),
  ]) {
    const client = new CustomGateway("", callbacks, async () => chat(steps, 1));
    await client.ask("Find the icon");
    assert.deepEqual(log.errors.splice(0), ["Invalid region"]);
  }
  assert.deepEqual([log.zooms, log.actions], [[], []]);
});

test("Go can replace a rejected region once on the original view", async () => {
  for (const bad of [
    [{ ...zoom, x: 801 }],
    [click, { ...zoom, action: "box", y: 851 }],
    [{ ...zoom, action: "copy_region", w: 0 }],
  ]) {
    const { log, callbacks } = setup();
    const requests = [];
    const client = new OpenCodeGo("", callbacks, async (_, init) => {
      requests.push(JSON.parse(init.body).messages.at(-1).content);
      return chat([bad, [zoom]][requests.length - 1], requests.length);
    });
    await client.ask("Find the small icon");
    assert.deepEqual(log.errors, []);
    assert.deepEqual(log.actions, []);
    assert.deepEqual(log.zooms, [{ box: region, source: full }]);
    assert.deepEqual(log.done, ["Finished"]);
    assert.equal(log.frames, 1);
    assert.deepEqual(requests[1].slice(0, -1), requests[0]);
    assert.match(requests[1].at(-1).text, /1000/);
  }
});

test("Go offers only actions available on the current view and hides zoom after three crops", async () => {
  const { callbacks } = setup();
  callbacks.controlRefs = true;
  const client = new OpenCodeGo("", callbacks);
  const view = new View(client);
  await view.read(() => true);
  const offered = () => client.payload([], false, view).tools[0].function;
  const desktop = offered();
  const batch = desktop.parameters.properties.steps;
  assert(batch.items.properties.action.enum.includes("zoom"));
  assert(batch.items.properties.action.enum.includes("click_control"));
  assert(batch.maxItems > 1);
  assert.match(desktop.description, /Never request two zooms/);
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(offered(), desktop);
    await view.read(() => true, view.resolve([zoom]).box);
    const detail = offered().parameters.properties.steps;
    assert(!detail.items.properties.ref);
    assert.equal(detail.maxItems, 1);
    const actions = detail.items.properties.action.enum;
    assert(actions.includes("wait") && actions.includes("click"));
    for (const action of [
      "zoom",
      "type",
      "press",
      "copy_region",
      "click_control",
    ])
      assert(!actions.includes(action));
    await view.act(view.resolve([{ action: "wait", effect: "none" }]).steps);
    await view.read(() => true);
  }
  assert(!JSON.stringify(offered()).includes("zoom"));
  assert(
    offered().parameters.properties.steps.items.properties.action.enum.includes(
      "click_control",
    ),
  );
  assert.throws(() => view.resolve([zoom]), /Invalid region/);
  assert.equal(client.payload([], true, view).tools, undefined);
  assert(!JSON.stringify(tool).includes('"zoom"'));
});

test("Go can correct a bad region after a successful action without rearming or replaying it", async () => {
  const { callbacks, log } = setup();
  let armed = 0;
  callbacks.arm = () => armed++;
  const requests = [];
  const client = new OpenCodeGo("", callbacks, async (_, init) => {
    requests.push(JSON.parse(init.body));
    return chat(
      [[zoom, zoom], [click], [{ ...zoom, w: 600 }], [zoom], [click]][
        requests.length - 1
      ],
      requests.length,
    );
  });
  await client.ask("Select the small icon");
  assert.deepEqual(log.errors, []);
  assert.deepEqual(log.zooms, [{ box: region, source: full }]);
  assert.deepEqual(log.actions, [
    { frame: full, steps: [click] },
    { frame: updated, steps: [mapped] },
  ]);
  assert.deepEqual(
    requests.map(
      (body) => body.tools[0].function.parameters.properties.steps.maxItems,
    ),
    [8, 1, 8, 1, 1, 8],
  );
  assert.equal(armed, 4);
  assert.equal(log.frames, 3);
  assert(!JSON.stringify(requests[4]).includes(full));
  assert(!JSON.stringify(requests[5]).includes(closeup));
});

test("Go stops on a second invalid zoom on the same view, even with a fresh call ID", async () => {
  const { callbacks, log } = setup();
  let calls = 0;
  const client = new OpenCodeGo("", callbacks, async () =>
    chat([zoom, zoom], ++calls),
  );
  await client.ask("Find the small icon");
  assert.equal(calls, 2);
  assert.equal(log.frames, 1);
  assert.deepEqual(log.errors, ["Invalid region"]);
  assert.deepEqual(log.actions, []);
  assert.deepEqual(log.zooms, []);
});

test("Go can recover from a nested zoom even after correcting the full screen", async () => {
  const { callbacks, log } = setup();
  const replies = [[zoom, zoom], [zoom], [zoom], [click]];
  let calls = 0;
  const client = new OpenCodeGo("", callbacks, async () =>
    chat(replies[calls], ++calls),
  );
  await client.ask("Select the small icon");
  assert.deepEqual(log.errors, []);
  assert.deepEqual(log.done, ["Finished"]);
  assert.equal(calls, 5);
  assert.deepEqual(log.zooms, [{ box: region, source: full }]);
  assert.deepEqual(log.actions, [{ frame: updated, steps: [mapped] }]);
});

test("Go can correct two zooms and then an invalid close-up batch without executing any prefix", async () => {
  const { callbacks, log } = setup();
  const wait = { action: "wait", effect: "none" };
  const steps = [
    [zoom, { ...zoom, x: 0 }],
    [zoom],
    [
      click,
      { action: "type", text: "sample", effect: "none" },
      { action: "press", text: "Enter", effect: "run" },
    ],
    [wait],
  ];
  const requests = [];
  const client = new OpenCodeGo("", callbacks, async (_, init) => {
    requests.push(JSON.parse(init.body).messages.at(-1).content);
    return chat(steps[requests.length - 1], requests.length);
  });
  await client.ask("Inspect the project panel");
  assert.deepEqual(log.errors, []);
  assert.deepEqual(log.done, ["Finished"]);
  assert.deepEqual(log.actions, [{ frame: updated, steps: [wait] }]);
  assert.equal(log.zooms.length, 1);
  assert.equal(log.frames, 2);
  assert.deepEqual(requests[1].slice(0, -1), requests[0]);
  assert.deepEqual(requests[3].slice(0, -1), requests[2]);
  assert.match(requests[3].at(-1).text, /wait/);
  assert(!JSON.stringify(requests[3]).includes(full));
});

test("Go never replays input or shares a new image to correct a nested zoom", async () => {
  const { log, callbacks } = setup();
  const requests = [];
  const client = new OpenCodeGo("", callbacks, async (_, init) => {
    requests.push(JSON.parse(init.body).messages.at(-1).content);
    return chat([zoom], requests.length);
  });
  await client.ask("Inspect the icon");
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2].slice(0, -1), requests[1]);
  assert.match(requests[2].at(-1).text, /close-up/);
  assert.equal(log.frames, 1);
  assert.equal(log.zooms.length, 1);
  assert.deepEqual(log.actions, []);
  assert.deepEqual(log.errors, ["Invalid region"]);
});

test("Go stops on stale crops, references and cancellation during correction", async () => {
  for (const scenario of ["crop", "reference", "stop"]) {
    const { log, callbacks } = setup();
    let calls = 0;
    if (scenario === "crop")
      callbacks.zoom = async () => ({
        frame: updated,
        image: closeup,
        region: { ...region, x: 0 },
      });
    const client = new OpenCodeGo("", callbacks, async () => {
      if (++calls === 1) {
        if (scenario === "crop") return chat([zoom], calls);
        if (scenario === "reference")
          return chat([{ ...zoom, ref: "bad" }], calls);
        return chat([{ ...zoom, w: 900 }], calls);
      }
      client.close();
      return chat([click], calls);
    });
    await client.ask("Inspect the icon");
    assert.equal(calls, scenario === "stop" ? 2 : 1);
    assert.deepEqual(log.errors, scenario === "stop" ? [] : ["Invalid region"]);
    assert.deepEqual(log.actions, []);
  }
});

test("only one point on the close-up can be acted upon and bindings are single use", async () => {
  const { callbacks, log } = setup();
  const view = new View(callbacks);
  const current = () => true;
  await view.read(current);
  await view.read(current, view.resolve([zoom]).box);
  for (const steps of [
    [zoom],
    [click, click],
    [{ action: "click", effect: "none" }],
    [{ action: "type", effect: "none", text: "word" }],
    [{ action: "copy_region", effect: "none", ...region }],
    [{ ...click, x: 1000 }],
    [{ ...click, y: 1001 }],
  ])
    assert.throws(() => view.resolve(steps));
  const label = { ...click, action: "label", text: "Find" };
  assert.deepEqual(view.resolve([label]).steps, [{ ...label, x: 700, y: 280 }]);
  const box = { action: "box", effect: "none", x: 0, y: 200, w: 500, h: 300 };
  assert.deepEqual(view.resolve([box]).steps, [
    { action: "box", effect: "none", x: 600, y: 280, w: 100, h: 45 },
  ]);
  const sensitive = { ...click, effect: "delete" };
  const { steps } = view.resolve([sensitive]);
  await view.act(steps);
  assert.throws(() => view.act(steps), /target changed/);
  assert.deepEqual(log.actions, [
    { frame: updated, steps: [{ ...mapped, effect: "delete" }] },
  ]);
  assert(!JSON.stringify(view).includes(full));
});

test("pixel rounding is accounted for and a wait restores the whole view", async () => {
  const { callbacks, log } = setup();
  const view = new View({
    ...callbacks,
    zoom: async () => ({
      frame: updated,
      image: closeup,
      region: { ...region, x: 600.5, w: 199.5 },
    }),
  });
  const current = () => true;
  await view.read(current);
  const wait = [{ action: "wait", effect: "none" }];
  for (let i = 0; i < 3; i++) {
    await view.read(current, view.resolve([zoom]).box);
    assert.equal(view.resolve([click]).steps[0].x, 700.25);
    await view.act(view.resolve(wait).steps);
    assert.match((await view.read(current)).prompt, /full screen/i);
    assert.deepEqual(view.resolve([click]).steps, [click]);
  }
  assert.throws(() => view.resolve([zoom]), /Invalid region/);
  assert.deepEqual(log.actions, Array(3).fill({ frame: updated, steps: wait }));
});

test("the crop consumes the original binding, even if two observations use identical images", async () => {
  const { callbacks, log } = setup();
  const bound = callbacks.bind(full);
  let current = true;
  bound.zoom = () => {
    if (!current) throw Error("Paused · The target changed. Ask again.");
    assert.fail("stale observation");
  };
  callbacks.bind = () => bound;
  callbacks.zoom = (box, source, original) => {
    assert.equal(source, full);
    assert.equal(original, bound);
    return original.zoom(box);
  };
  const client = new CustomGateway("", callbacks, async () => {
    current = false;
    return chat([zoom], 1);
  });
  await client.ask("Find the icon");
  assert.deepEqual(log.errors, ["Paused · The target changed. Ask again."]);
  assert.deepEqual(log.actions, []);
});

test("points rounding outside the inspected logical pixels are refused", async () => {
  const { callbacks } = setup();
  const view = new View({
    ...callbacks,
    zoom: async () => ({
      image: closeup,
      frame: updated,
      region,
      bounds: { width: 1280, height: 720 },
    }),
  });
  await view.read(() => true);
  await view.read(() => true, view.resolve([zoom]).box);
  assert.throws(() => view.resolve([{ ...click, x: 999 }]), /Invalid position/);
  assert.throws(() => view.resolve([{ ...click, y: 999 }]), /Invalid position/);
  assert.deepEqual(view.resolve([click]).steps, [mapped]);
});

test("a missing, stale or misaligned close-up ends the turn before sending any more data", async () => {
  for (const invalid of [
    null,
    { image: "" },
    { frame: "" },
    { image: "https://example.org/image" },
    { image: updated },
    { image: full },
    { region: { ...region, x: 575 } },
    { region: { ...region, h: Infinity } },
  ]) {
    const { callbacks, log } = setup();
    callbacks.zoom = async () =>
      invalid && { image: closeup, frame: updated, region, ...invalid };
    let requests = 0;
    const client = new CustomGateway("", callbacks, async () =>
      chat([zoom], ++requests),
    );
    await client.ask("Find the icon");
    assert.equal(requests, 1);
    assert.equal(log.errors.length, 1);
    assert.equal(log.observed.length, 1);
    assert.deepEqual(log.actions, []);
  }
});

test("Stop during capture or inspection discards the crop and the pending action", async () => {
  for (const phase of ["zoom", "observe", "reply"]) {
    const { callbacks, log } = setup();
    let requests = 0;
    const client = new CustomGateway(
      "",
      {
        ...callbacks,
        zoom: async (...args) => {
          if (phase === "zoom") client.interrupt();
          return callbacks.zoom(...args);
        },
        observe: async (...args) => {
          if (phase === "observe" && args[0] === updated) client.interrupt();
          return callbacks.observe(...args);
        },
      },
      async () => {
        requests++;
        if (requests === 2) client.interrupt();
        return chat(requests === 1 ? [zoom] : [click], requests);
      },
    );
    await client.ask("Find the icon");
    assert.equal(requests, phase === "reply" ? 2 : 1);
    assert.deepEqual([log.done, log.errors, log.actions], [[], [], []]);
    client.close();
  }
});

for (const provider of ["here", "studio", "ollama"]) {
  test(
    provider +
      " zoom stays local, removes the old image and uses full-screen coordinates",
    async () => {
      const { callbacks, log } = setup();
      const requests = [];
      const replies = [
        ...(provider === "here" ? [{ kind: "task" }] : []),
        { answer: "", steps: [zoom] },
        { answer: "", steps: [click] },
        provider === "here"
          ? { steps: [mapped] }
          : { answer: "Finished", steps: [] },
      ];
      const client = new LocalVision(
        null,
        {
          ...callbacks,
          provider,
          model: "qwen3-vl:2b-instruct",
          server: async () => "http://127.0.0.1:1/private",
        },
        async (url, init) => {
          assert.equal(new URL(url).hostname, "127.0.0.1");
          if (url.endsWith("/api/show"))
            return Response.json({ capabilities: ["vision"] });
          if (url.endsWith("/v1/models"))
            return Response.json({
              data: [
                { id: "qwen3-vl:2b-instruct", owned_by: "monstarx-studio" },
              ],
            });
          requests.push(JSON.parse(init.body));
          const message = { content: JSON.stringify(replies.shift()) };
          return Response.json(
            provider === "ollama" ? { message } : { choices: [{ message }] },
          );
        },
      );
      await client.ask("Click the small icon");
      assert.deepEqual(log.errors, []);
      assert.equal(log.done.length, 1);
      if (provider === "here") assert.match(log.done[0], /can’t tell/);
      assert.deepEqual(log.zooms, [{ box: region, source: full }]);
      assert.deepEqual(log.actions, [{ frame: updated, steps: [mapped] }]);
      const [start, detail, end] = requests
        .slice(-3)
        .map((x) => JSON.stringify(x));
      assert.match(start, /zoom/);
      assert(detail.includes(closeup.split(",")[1]));
      assert(!detail.includes(updated.split(",")[1]));
      assert(!detail.includes(full.split(",")[1]));
      assert(!detail.includes("Full-screen hints"));
      assert(!end.includes(closeup.split(",")[1]));
      client.close();
    },
  );
}
