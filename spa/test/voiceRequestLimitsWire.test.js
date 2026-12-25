// @vitest-environment jsdom
// The app and the bridge's own voice adapter, with a model that goes on calling
// for as long as it is answered (#1968).
import { expect, it, vi } from "vitest";
import { answers, ask, harbor, notices, spoken, takesTheNextRequest, toldModel, voice, withModel, world } from "./voiceWireHarness.js";

withModel("looping_model_wire_probe", "BUILD_VOICE_LOOPING_MODEL");

/** The model answers the user with these calls, over and over. */
const askFor = (name, ...args) => ask({ name, arguments: args });
const quiet = () => new Promise((done) => { setTimeout(done, 400); });
const goesOn = (live) => takesTheNextRequest(live, { name: "navigate", arguments: [harbor] });

/** The model was cut off, spoke the line, was cut off again and made no more calls. */
async function stopped(line) {
  await vi.waitFor(() => expect(notices()).toEqual([line]), { timeout: 10_000 });
  await vi.waitFor(() => expect(toldModel().filter(({ type }) => type === "conversation.item.truncate")).toHaveLength(2), { timeout: 5_000 });
  const events = toldModel().length;
  await quiet();
  expect(toldModel()).toHaveLength(events);
  expect(spoken()).toEqual([expect.stringContaining(`${line}.`)]);
}

it("ends a turn that repeats a refused call without end", async () => {
  const live = await voice();
  askFor("navigate", { ...harbor, planet: "Mars" }, { ...harbor, city: "Harbor" });
  await stopped("Voice stopped without changing anything");
  expect(answers()).toEqual([
    { error: "invalid_arguments", hint: expect.stringMatching(/planet is not accepted/u) },
    { error: "invalid_arguments", hint: expect.stringMatching(/city is not accepted/u) },
  ]);
  await goesOn(live);
});

it("files one task for a call that repeats the same title without end", async () => {
  const live = await voice();
  askFor("create_task", { title: "Paint the pier", project: "Harbor Site" }, { title: "paint  the pier ", project: "harbor site" });
  await stopped("Voice stopped after filing 1 task");
  expect(world.filed).toEqual(["Paint the pier"]);
  const [first, ...repeats] = answers();
  expect(first).toMatchObject({ status: "filed", number: 1, note: expect.stringMatching(/no description/u) });
  expect(repeats).toEqual([1, 2].map(() => expect.objectContaining({ status: "already_done", first_result: first })));
  await goesOn(live);
});

it("files ten tasks for a call that goes on with slightly different titles", async () => {
  const live = await voice();
  const titles = Array.from({ length: 40 }, (_, at) => `Paint the pier, part ${at + 1}`);
  askFor("create_task", ...titles.map((title) => ({ title, project: "Harbor Site" })));
  await stopped("Voice stopped after filing 10 tasks");
  expect(world.filed).toEqual(titles.slice(0, 10));
  await goesOn(live);
});

it("ends a turn that opens pages without end", async () => {
  const live = await voice();
  askFor("navigate", harbor, { kind: "project", name: "Lantern Notes" });
  await stopped("Voice stopped after opening 30 pages");
  expect(world.opened).toHaveLength(30);
  await goesOn(live);
});
